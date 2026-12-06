/**
 * Antalen till Vndy efter en påfyllning eller inventering i appen (Fyll på, Lager, Påfyllning).
 * Se docs/vndy-api.md.
 *
 * Per automat (kopplad till Vndy):
 *
 *   1. Köpen läses in först (GET /transactions), så att saldot har med köp som skett just nu.
 *   2. Facken läses (GET /slots) och sparas.
 *   3. För varje titel med ett känt saldo jämförs saldot med summan i titelns fack (./plan.ts).
 *   4. Varje fack som ska ändras skrivs med det gamla antalet (setSlotStock, "med det gamla
 *      värdet"). Har facket ändrats sedan läsningen (409, t.ex. ett köp) läses facken om och
 *      planen räknas om, en gång.
 *   5. Utfallet sparas i vndy_pushes. Gick det inte fram väntar automaten: cron försöker igen
 *      efter 5, 10, 20, 40 och 60 min (adressen saknas hos Vndy: 60 min), högst ett dygn.
 *
 * VNDY_PUSH_ENABLED=false stänger av sändningen (status "off"). Token läses ur Vault och står
 * aldrig i ett fel. Testerna använder ./testing/fake-vndy.ts, aldrig riktiga Vndy.
 */

import "server-only";

import { sql } from "drizzle-orm";

import { getServiceDb, type Db } from "@/db/client";
import type { AwishErrorKind } from "@/server/awish/grpc-client";
import type { MachinePushResult, WebPushResult } from "@/server/awish/web-service";

import { VndyError, type VndyApi, type VndyErrorKind, type VndySlot } from "./client";
import { ensureVndyProducts, lockVndySource, productsInSlots } from "./import";
import { planLaneTargets, type LaneWrite } from "./plan";
import { vndyPushEnabled } from "./push-flag";
import {
  defaultVndyConnect,
  loadVndySource,
  query,
  readVndyToken,
  type VndySourceRow,
} from "./source";
import { machineLocation, saveVndyLanes } from "./stock";
import { syncVndyMachineTransactions } from "./sync";

export interface VndyPushDeps {
  serviceDb?: Db;
  connect?: (token: string) => VndyApi;
  env?: Record<string, string | undefined>;
  now?: () => Date;
  /** Användaren som startade sändningen (loggen). */
  actorId?: string | null;
  /** Ingen ny automat efter den här tiden (ms sedan epoch). */
  deadlineAt?: number;
}

/** Väntan före nästa automatiska försök, efter försök nummer n (1, 2, …). */
export function vndyRetryDelayMs(attempt: number, kind: string | null): number {
  if (kind === "not_supported" || kind === "forbidden" || kind === "auth") return 60 * 60_000;
  const minutes = [5, 10, 20, 40, 60];
  return (minutes[Math.min(Math.max(attempt, 1), minutes.length) - 1] ?? 60) * 60_000;
}

/** Försöken slutar efter så här länge (påfyllningen står kvar i appen). */
export const VNDY_RETRY_WINDOW_MS = 24 * 3_600_000;

function awishKind(kind: VndyErrorKind | "other"): AwishErrorKind {
  switch (kind) {
    case "auth":
    case "forbidden":
      return "auth";
    case "not_found":
      return "not_found";
    case "rate_limit":
      return "rate_limited";
    case "network":
      return "unavailable";
    case "server":
      return "server";
    case "format":
      return "invalid_response";
    default:
      return "changed";
  }
}

interface VndyMachineRow extends Record<string, unknown> {
  machine_id: string;
  code: string;
  source_id: string;
  source_machine_id: string;
  external_id: string;
}

/** Automaterna (av de givna) som är kopplade till en aktiv Vndy-källa i organisationen. */
export async function vndyMachinesOf(
  db: Db,
  org: string,
  machineIds: readonly string[],
): Promise<VndyMachineRow[]> {
  if (machineIds.length === 0) return [];
  return query<VndyMachineRow>(
    db,
    sql`select distinct on (m.id) m.id::text as machine_id, m.code, ds.id::text as source_id,
               sm.id::text as source_machine_id, sm.external_id
        from public.machines m
        join public.source_machines sm
          on sm.organization_id = m.organization_id and sm.machine_id = m.id
        join public.data_sources ds
          on ds.organization_id = sm.organization_id and ds.id = sm.data_source_id
        join public.organizations o on o.id = m.organization_id
        where m.organization_id = ${org}::uuid
          and m.id in (select jsonb_array_elements_text(${JSON.stringify([...new Set(machineIds)])}::jsonb)::uuid)
          and ds.provider = 'vndy' and ds.archived_at is null and not o.is_demo
        order by m.id, sm.created_at desc`,
  );
}

/** Plan för en automat: facken mot saldot (titel → saldo i automaten, bara räknade titlar). */
async function planFor(
  db: Db,
  input: {
    org: string;
    source: VndySourceRow;
    row: VndyMachineRow;
    slots: readonly VndySlot[];
    at: Date;
  },
): Promise<{ writes: LaneWrite[]; titlesWithoutSlot: string[] }> {
  // Ett tomt svar eller ett fack utan antal: planen skulle bygga på gissade antal. Försöker igen.
  if (input.slots.length === 0 || input.slots.some((s) => !s.quantityKnown)) {
    throw new VndyError("format", "Vndy svarade utan antal i facken. Försöker igen senare.");
  }
  return db.transaction(async (tx) => {
    await lockVndySource(tx, input.source.id);
    await saveVndyLanes(tx, {
      org: input.org,
      sourceId: input.source.id,
      sourceMachineId: input.row.source_machine_id,
      slots: input.slots,
      at: input.at,
    });
    const titles = await ensureVndyProducts(
      tx,
      input.org,
      input.source.id,
      productsInSlots(input.slots),
    );
    const locationId = await machineLocation(tx, input.org, input.row.machine_id);
    const levels = await query<{ title_id: string; quantity: number; name: string }>(
      tx,
      sql`select l.title_id::text as title_id, l.quantity, t.name
          from public.stock_levels l
          join public.titles t on t.organization_id = l.organization_id and t.id = l.title_id
          where l.organization_id = ${input.org}::uuid and l.location_id = ${locationId}::uuid
            and l.last_counted_at is not null`,
    );
    const lanes = input.slots.map((s) => ({
      slotNo: s.slotNo,
      titleId: s.productId ? (titles.get(s.productId) ?? null) : null,
      quantity: s.quantity,
    }));
    const level = new Map(levels.map((l) => [l.title_id, Number(l.quantity)]));
    const inLanes = new Set(lanes.flatMap((l) => (l.titleId ? [l.titleId] : [])));
    return {
      writes: planLaneTargets(lanes, level),
      titlesWithoutSlot: levels
        .filter((l) => Number(l.quantity) > 0 && !inLanes.has(l.title_id))
        .map((l) => l.name),
    };
  });
}

async function previousFailures(db: Db, org: string, machineId: string): Promise<number> {
  const rows = await query<{ status: string }>(
    db,
    sql`select status from public.vndy_pushes
        where organization_id = ${org}::uuid and machine_id = ${machineId}::uuid
        order by created_at desc, id desc limit 10`,
  );
  let n = 0;
  for (const r of rows) {
    if (r.status !== "failed") break;
    n += 1;
  }
  return n;
}

async function recordPush(
  db: Db,
  input: {
    org: string;
    sourceId: string;
    machineId: string;
    status: "ok" | "nothing" | "failed";
    lanes: unknown[];
    slotsUpdated: number;
    errorKind: string | null;
    error: string | null;
    actorId: string | null;
    at: Date;
  },
): Promise<void> {
  const attempt =
    input.status === "failed" ? (await previousFailures(db, input.org, input.machineId)) + 1 : 1;
  const next =
    input.status === "failed"
      ? new Date(input.at.getTime() + vndyRetryDelayMs(attempt, input.errorKind)).toISOString()
      : null;
  await db.execute(
    sql`insert into public.vndy_pushes
          (organization_id, data_source_id, machine_id, status, lanes, slots_updated, error_kind,
           error, attempt, next_attempt_at, actor_id)
        values (${input.org}::uuid, ${input.sourceId}::uuid, ${input.machineId}::uuid,
                ${input.status}, ${JSON.stringify(input.lanes.slice(0, 200))}::jsonb,
                ${input.slotsUpdated}, ${input.errorKind},
                ${input.error ? input.error.slice(0, 300) : null}, ${attempt},
                ${next}::timestamptz, ${input.actorId}::uuid)`,
  );
}

/** Skickar en automats antal till Vndy. Kastar aldrig; felet står i resultatet. */
async function pushOne(
  db: Db,
  api: VndyApi,
  input: { org: string; source: VndySourceRow; row: VndyMachineRow; deps: VndyPushDeps },
): Promise<MachinePushResult> {
  const now = input.deps.now ?? (() => new Date());
  const { org, source, row } = input;
  const base: MachinePushResult = {
    machineId: row.machine_id,
    machineCode: row.code,
    status: "nothing",
    slotsUpdated: 0,
    titlesWithoutSlot: [],
  };
  const lanesLog: {
    slotNo: number;
    titleId: string;
    from: number;
    to: number;
    ok: boolean;
    error?: string;
  }[] = [];
  let updated = 0;
  try {
    await syncVndyMachineTransactions(
      { db, now },
      source,
      { id: row.source_machine_id, externalId: row.external_id, machineId: row.machine_id },
      api,
      { maxPages: 2 },
    );
    let slots = await api.slots(row.external_id);
    let plan = await planFor(db, { org, source, row, slots, at: now() });
    let retried = false;
    for (let i = 0; i < plan.writes.length; i++) {
      const w = plan.writes[i]!;
      try {
        await api.setSlotStock(row.external_id, w.slotNo, { quantity: w.to, expected: w.from });
        updated += 1;
        lanesLog.push({ ...w, ok: true });
      } catch (error) {
        if (error instanceof VndyError && error.kind === "conflict" && !retried) {
          // Facket ändrades hos Vndy sedan läsningen (t.ex. ett köp): läs om köpen och facken
          // och räkna om planen för facken som återstår, en gång.
          retried = true;
          await syncVndyMachineTransactions(
            { db, now },
            source,
            { id: row.source_machine_id, externalId: row.external_id, machineId: row.machine_id },
            api,
            { maxPages: 1 },
          );
          slots = await api.slots(row.external_id);
          const done = new Set(lanesLog.filter((l) => l.ok).map((l) => l.slotNo));
          plan = await planFor(db, { org, source, row, slots, at: now() });
          plan = { ...plan, writes: plan.writes.filter((x) => !done.has(x.slotNo)) };
          i = -1;
          continue;
        }
        throw error;
      }
    }
    const status = updated > 0 ? "ok" : "nothing";
    await recordPush(db, {
      org,
      sourceId: source.id,
      machineId: row.machine_id,
      status,
      lanes: lanesLog,
      slotsUpdated: updated,
      errorKind: null,
      error: null,
      actorId: input.deps.actorId ?? null,
      at: now(),
    });
    return {
      ...base,
      status: updated > 0 ? "pushed" : "nothing",
      slotsUpdated: updated,
      titlesWithoutSlot: plan.titlesWithoutSlot,
    };
  } catch (error) {
    const kind = error instanceof VndyError ? error.kind : ("other" as const);
    const message =
      error instanceof VndyError ? error.message : "Vndy kunde inte ta emot antalen just nu.";
    if (!(error instanceof VndyError)) {
      console.error("[vndy] sändningen", error instanceof Error ? error.name : "fel");
    }
    await recordPush(db, {
      org,
      sourceId: source.id,
      machineId: row.machine_id,
      status: "failed",
      lanes: lanesLog,
      slotsUpdated: updated,
      errorKind: kind,
      error: message,
      actorId: input.deps.actorId ?? null,
      at: now(),
    }).catch(() => undefined);
    return {
      ...base,
      status: "error",
      slotsUpdated: updated,
      error: message,
      errorKind: awishKind(kind),
    };
  }
}

/**
 * Skickar antalen för de givna automaterna (bara de som är kopplade till Vndy) till Vndy.
 * Samma form som Awish-sändningen (WebPushResult), så att Fyll på visar beskedet likadant.
 * `status: "off"` när sändningen är avstängd, ingen automat är kopplad till Vndy eller ingen
 * token är sparad.
 */
export async function pushStockToVndy(
  organizationId: string,
  machineIds: readonly string[],
  deps: VndyPushDeps = {},
): Promise<WebPushResult> {
  const env = deps.env ?? process.env;
  if (!vndyPushEnabled(env)) return { status: "off", reason: "disabled", machines: [] };
  const db = deps.serviceDb ?? getServiceDb();
  const rows = await vndyMachinesOf(db, organizationId, machineIds);
  if (rows.length === 0) return { status: "off", reason: "no_source", machines: [] };
  const results: MachinePushResult[] = [];
  const bySource = new Map<string, VndyMachineRow[]>();
  for (const r of rows) bySource.set(r.source_id, [...(bySource.get(r.source_id) ?? []), r]);
  let anyToken = false;
  for (const [sourceId, list] of bySource) {
    const source = await loadVndySource(db, sourceId);
    const token = source ? await readVndyToken(db, source).catch(() => null) : null;
    if (!source || !token) continue;
    anyToken = true;
    const api = (deps.connect ?? ((t: string) => defaultVndyConnect(t, env)))(token);
    for (const row of list) {
      if (deps.deadlineAt !== undefined && Date.now() > deps.deadlineAt) {
        results.push({
          machineId: row.machine_id,
          machineCode: row.code,
          status: "error",
          slotsUpdated: 0,
          titlesWithoutSlot: [],
          error: "Tiden tog slut. Appen försöker igen själv.",
          errorKind: "budget",
        });
        continue;
      }
      results.push(await pushOne(db, api, { org: organizationId, source, row, deps }));
    }
  }
  if (!anyToken) return { status: "off", reason: "no_credentials", machines: [] };
  return { status: "done", machines: results };
}

/** Automater vars senaste sändning till Vndy inte gick fram och som ska försökas igen nu. */
export async function dueVndyRetries(
  db: Db,
  now: Date,
): Promise<{ organizationId: string; machineId: string }[]> {
  const rows = await query<{ organization_id: string; machine_id: string }>(
    db,
    sql`select p.organization_id::text as organization_id, p.machine_id::text as machine_id
        from (
          select distinct on (organization_id, machine_id) organization_id, machine_id, status,
                 next_attempt_at, created_at
          from public.vndy_pushes
          order by organization_id, machine_id, created_at desc, id desc
        ) p
        join public.organizations o on o.id = p.organization_id
        where p.status = 'failed' and not o.is_demo and o.archived_at is null
          and p.next_attempt_at <= ${now.toISOString()}::timestamptz
          and p.created_at > ${now.toISOString()}::timestamptz
                             - make_interval(secs => ${VNDY_RETRY_WINDOW_MS / 1000})
        order by p.next_attempt_at
        limit 50`,
  );
  return rows.map((r) => ({ organizationId: r.organization_id, machineId: r.machine_id }));
}

/** Cron: nya försök för automater som väntar på Vndy. Kastar aldrig. */
export async function retryPendingVndyPushes(
  deps: VndyPushDeps & { deadlineAt: number },
): Promise<{ tried: number; cleared: number }> {
  const db = deps.serviceDb ?? getServiceDb();
  const now = deps.now ?? (() => new Date());
  if (!vndyPushEnabled(deps.env ?? process.env)) return { tried: 0, cleared: 0 };
  let tried = 0;
  let cleared = 0;
  try {
    const due = await dueVndyRetries(db, now());
    for (const d of due) {
      // Tidsbudgeten gäller klockan, inte den (ev. inskjutna) tiden för försöken.
      if (Date.now() > deps.deadlineAt) break;
      const r = await pushStockToVndy(d.organizationId, [d.machineId], { ...deps, serviceDb: db });
      tried += 1;
      if (r.status === "done" && r.machines.every((m) => m.status !== "error")) cleared += 1;
    }
  } catch (error) {
    console.error("[vndy] nya försök", error instanceof Error ? error.name : "fel");
  }
  return { tried, cleared };
}

/** Automater (av organisationens) som väntar på en sändning till Vndy, med tiden för felet. */
export async function pendingVndyPushes(
  db: Db,
  org: string,
): Promise<{ machineId: string; code: string; failedAt: string; error: string | null }[]> {
  const rows = await query<{
    machine_id: string;
    code: string;
    created_at: Date | string;
    error: string | null;
  }>(
    db,
    sql`select p.machine_id::text as machine_id, m.code, p.created_at, p.error
        from (
          select distinct on (machine_id) machine_id, status, created_at, error
          from public.vndy_pushes
          where organization_id = ${org}::uuid
          order by machine_id, created_at desc, id desc
        ) p
        join public.machines m on m.organization_id = ${org}::uuid and m.id = p.machine_id
        where p.status = 'failed' and m.archived_at is null
        order by m.code`,
  );
  return rows.map((r) => ({
    machineId: r.machine_id,
    code: r.code,
    failedAt: (r.created_at instanceof Date ? r.created_at : new Date(r.created_at)).toISOString(),
    error: r.error,
  }));
}
