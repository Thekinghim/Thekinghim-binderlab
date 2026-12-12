/**
 * Antalen till Vndy efter en påfyllning, inventering, svinn eller ångra i appen (Fyll på,
 * Lager, Påfyllning, Att göra). Se docs/vndy-api.md.
 *
 * Per automat (kopplad till Vndy), en sändning i taget (lånet i private.vndy_push_locks; en
 * andra sändning väntar en stund på den första, annars tar cron den):
 *
 *   1. Köpen läses in först (GET /transactions), så att saldot har med köp som skett just nu.
 *   2. Facken läses (GET /slots) och sparas. Planen låser automatens lagerplats medan saldot
 *      läses och sparar den högsta händelsen där (vndy_pushes.planned_seq): en ändring i appen
 *      efter den skickas i nästa sändning, även om den sparas medan sändningen pågår.
 *   3. Bara titlar som ändrats i appen och inte nått Vndy skickas (./stock.ts
 *      unsentVndyChanges). Målet per titel (./plan.ts vndyTitleTarget):
 *        - inventering: det räknade antalet (saldot);
 *        - annars Vndys antal nu + ändringarna i appen, minus det som redan skrivits för dem,
 *          men aldrig förbi saldot och aldrig åt andra hållet. Ett köp som inte lästs in än
 *          står kvar, och en påfyllning som redan finns i Vndy läggs aldrig till igen.
 *      Ett fack över 999 skickas aldrig (titeln väntar, med ett tydligt fel).
 *   4. Varje fack skrivs med det gamla antalet (PUT …/stock med {quantity, expectedQuantity})
 *      och en Idempotency-Key av sändningens id, facket, det gamla och det nya antalet och
 *      försöket. Svarar Vndy inte (timeout) skickas samma anrop med samma nyckel en gång
 *      till: gick det första fram svarar Vndy samma sak utan en andra skrivning. En senare
 *      sändning har alltid nya nycklar (den läser facken på nytt, och expectedQuantity
 *      stoppar en skrivning som redan gått fram).
 *   5. 409 quantity_changed: facket ändrades sedan läsningen (oftast ett köp). Köpen och facken
 *      läses om och planen görs om (samma regel som i 3, med det som redan skrivits i den här
 *      sändningen avdraget), en gång, med nya nycklar. Ett andra 409 lämnar automaten
 *      väntande (cron försöker igen om 5 min).
 *   6. Utfallet sparas i vndy_pushes. Gick det inte fram väntar automaten: cron försöker igen
 *      efter 5, 10, 20, 40 och 60 min (adressen saknas eller Vndy nekade anropet: 60 min; vid
 *      429 minst Vndys väntetid), högst ett dygn. Cron tar också automater med ändringar som
 *      ingen sändning tagit (telefonen stängdes före sändningen). Kortet i Datakällor, Fyll på
 *      och vakten visar det, med Försök igen.
 *
 * Vndy tar emot högst 30 skrivningar per 60 s (klienten räknar, ./client.ts); det som inte
 * hinns med väntar till nästa försök. VNDY_PUSH_ENABLED=false stänger av sändningen (status
 * "off"; påslaget som standard, ./push-flag.ts). Token läses ur Vault och står aldrig i ett
 * fel. Testerna använder ./testing/fake-vndy.ts, aldrig riktiga Vndy.
 */

import "server-only";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";

import { getServiceDb, type Db, type Tx } from "@/db/client";
import type { AwishErrorKind } from "@/server/awish/grpc-client";
import type { MachinePushResult, WebPushResult } from "@/server/awish/web-service";

import {
  VNDY_MAX_QUANTITY,
  VndyError,
  type VndyApi,
  type VndyErrorKind,
  type VndySlot,
} from "./client";
import { ensureVndyProducts, lockVndySource, productsInSlots } from "./import";
import { planVndyWrites, type LaneWrite } from "./plan";
import { vndyPushEnabled } from "./push-flag";
import {
  defaultVndyConnect,
  loadVndySource,
  query,
  readVndyToken,
  type VndySourceRow,
} from "./source";
import type { VndyPushInProgress } from "./lane-history";
import { checkVndyPrices } from "./price-guard";
import { machineLocation, saveVndyLanes, unsentVndyChanges, VNDY_HOLD_MS } from "./stock";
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
  /** Så länge en sändning väntar på en annan sändning till samma automat (ms). */
  lockWaitMs?: number;
}

/** Väntan före nästa automatiska försök, efter försök nummer n (1, 2, …). */
export function vndyRetryDelayMs(attempt: number, kind: string | null): number {
  if (kind === "pending") return 2 * 60_000;
  if (kind === "not_supported" || kind === "forbidden" || kind === "auth" || kind === "rejected") {
    return 60 * 60_000;
  }
  const minutes = [5, 10, 20, 40, 60];
  return (minutes[Math.min(Math.max(attempt, 1), minutes.length) - 1] ?? 60) * 60_000;
}

/** Försöken slutar efter så här länge (påfyllningen står kvar i appen). */
export const VNDY_RETRY_WINDOW_MS = 24 * 3_600_000;

/** Lånet för en sändning (en avbruten sändning låser aldrig automaten längre än så). */
const LOCK_LEASE_MS = 10 * 60_000;
/** Standardväntan på en annan sändning till samma automat. */
const LOCK_WAIT_MS = 15_000;
/** Cron tar ändringar som ingen sändning tagit först efter så här länge (appen hinner först). */
export const VNDY_UNSENT_GRACE_MS = 2 * 60_000;

function awishKind(kind: VndyErrorKind | "other" | "busy"): AwishErrorKind {
  switch (kind) {
    case "auth":
    case "forbidden":
      return "auth";
    case "not_found":
      return "not_found";
    case "rate_limit":
      return "rate_limited";
    case "network":
    case "busy":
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

/**
 * Sparat i appen, inte skickat än: Vndy-automaterna (av de givna) får en väntande rad i
 * vndy_pushes (error_kind 'pending', nytt försök om 2 min). Stängs telefonen innan sändningen
 * hinner göras tar cron den, och Datakällor, Fyll på och vakten ser att den väntar. Gör inget
 * när sändningen är avstängd. Kastar inte vidare (fel loggas).
 */
export async function markVndyMachinesPending(
  db: Db,
  org: string,
  machineIds: readonly string[],
  env: Record<string, string | undefined> = process.env,
): Promise<string[]> {
  try {
    if (machineIds.length === 0 || !vndyPushEnabled(env)) return [];
    const rows = await vndyMachinesOf(db, org, machineIds);
    if (rows.length === 0) return [];
    await db.execute(
      sql`insert into public.vndy_pushes
            (organization_id, data_source_id, machine_id, status, error_kind, error,
             attempt, next_attempt_at)
          select ${org}::uuid, r.source_id, r.machine_id, 'failed', 'pending',
                 'Sparat i Binderlab, skickas till Vndy.', 1,
                 now() + make_interval(secs => ${vndyRetryDelayMs(1, "pending") / 1000})
          from jsonb_to_recordset(${JSON.stringify(
            rows.map((r) => ({ source_id: r.source_id, machine_id: r.machine_id })),
          )}::jsonb) as r(source_id uuid, machine_id uuid)`,
    );
    return rows.map((r) => r.machine_id);
  } catch (error) {
    console.error("[vndy] väntande sändning", error instanceof Error ? error.name : "fel");
    return [];
  }
}

/** Lånet för en sändning till automaten. Sant när det togs. */
async function tryLock(db: Db, org: string, machineId: string, holder: string): Promise<boolean> {
  const rows = await query<{ holder: string }>(
    db,
    sql`insert into private.vndy_push_locks as k (organization_id, machine_id, holder, locked_until)
        values (${org}::uuid, ${machineId}::uuid, ${holder}::uuid,
                clock_timestamp() + make_interval(secs => ${LOCK_LEASE_MS / 1000}))
        on conflict (organization_id, machine_id) do update
          set holder = excluded.holder, locked_until = excluded.locked_until
          where k.locked_until < clock_timestamp()
        returning holder::text as holder`,
  );
  return rows[0]?.holder === holder;
}

/**
 * Lånet för automaten (private.vndy_push_locks): en skrivning till Vndy i taget per automat,
 * för sändningen av antal och för priserna (./price-set.ts). Sant när det togs inom `waitMs`.
 */
export async function lockMachine(
  db: Db,
  org: string,
  machineId: string,
  holder: string,
  waitMs: number,
): Promise<boolean> {
  const until = Date.now() + Math.max(0, waitMs);
  for (;;) {
    if (await tryLock(db, org, machineId, holder)) return true;
    if (Date.now() >= until) return false;
    await new Promise((r) => setTimeout(r, 250));
  }
}

export async function unlockMachine(db: Db, org: string, machineId: string, holder: string) {
  await db
    .execute(
      sql`delete from private.vndy_push_locks
          where organization_id = ${org}::uuid and machine_id = ${machineId}::uuid
            and holder = ${holder}::uuid`,
    )
    .catch(() => undefined);
}

/**
 * Det som redan skrivits till Vndy per titel i sändningar som inte gick hela vägen (failed)
 * efter planen i automatens senaste lyckade sändning: Vndys antal har redan med det.
 */
async function appliedInFailedPushes(
  db: Tx | Db,
  org: string,
  machineId: string,
): Promise<Map<string, number>> {
  const rows = await query<{ title_id: string; units: number }>(
    db,
    sql`select l ->> 'titleId' as title_id,
               sum((l ->> 'to')::int - (l ->> 'from')::int)::int as units
        from public.vndy_pushes p
        cross join lateral jsonb_array_elements(p.lanes) l
        where p.organization_id = ${org}::uuid and p.machine_id = ${machineId}::uuid
          and p.status = 'failed'
          -- Sändningarna görs en i taget per automat: sparad efter den senaste lyckade.
          and p.created_at > coalesce((
                select max(q.created_at) from public.vndy_pushes q
                where q.organization_id = p.organization_id and q.machine_id = p.machine_id
                  and q.status in ('ok', 'nothing')
              ), '-infinity'::timestamptz)
          and jsonb_typeof(l) = 'object' and (l ->> 'ok') = 'true'
          and l ->> 'titleId' is not null
        group by 1`,
  );
  return new Map(rows.map((r) => [r.title_id, Number(r.units)]));
}

/** Plan för en automat: titlarna som ändrats i appen, mot facken som de är nu. */
async function planFor(
  db: Db,
  input: {
    org: string;
    source: VndySourceRow;
    row: VndyMachineRow;
    slots: readonly VndySlot[];
    at: Date;
    /** Redan skrivet i den här sändningen, per titel. */
    applied: ReadonlyMap<string, number>;
    /** Skrivningarna hittills i sändningen (historiken per fack räknar dem som Binderlabs). */
    push?: VndyPushInProgress;
  },
): Promise<{
  writes: LaneWrite[];
  overMax: string[];
  titlesWithoutSlot: string[];
  /** Högsta händelsen i automatens lager när planen lästes (vndy_pushes.planned_seq). */
  plannedSeq: number;
}> {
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
      push: input.push,
    });
    const titles = await ensureVndyProducts(
      tx,
      input.org,
      input.source.id,
      productsInSlots(input.slots),
    );
    // Lagerplatsen låses (for update): ingen ny händelse kan sparas där förrän planen är läst
    // (främmande nyckeln i stock_events väntar på låset). Allt till och med den högsta
    // händelsen nu är med i saldot och i ändringarna nedan.
    const locationId = await machineLocation(tx, input.org, input.row.machine_id);
    const [mark] = await query<{ seq: number | string }>(
      tx,
      sql`select coalesce(max(seq), 0) as seq from public.stock_events
          where organization_id = ${input.org}::uuid and location_id = ${locationId}::uuid`,
    );
    const plannedSeq = Number(mark?.seq ?? 0);
    const levels = await query<{ title_id: string; quantity: number; name: string }>(
      tx,
      sql`select l.title_id::text as title_id, l.quantity, t.name
          from public.stock_levels l
          join public.titles t on t.organization_id = l.organization_id and t.id = l.title_id
          where l.organization_id = ${input.org}::uuid and l.location_id = ${locationId}::uuid
            and l.last_counted_at is not null`,
    );
    const changes = await unsentVndyChanges(tx, {
      org: input.org,
      machineId: input.row.machine_id,
      locationId,
      at: input.at,
    });
    const before = await appliedInFailedPushes(tx, input.org, input.row.machine_id);
    const applied = new Map(before);
    for (const [t, n] of input.applied) applied.set(t, (applied.get(t) ?? 0) + n);
    const lanes = input.slots.map((s) => ({
      slotNo: s.slotNo,
      titleId: s.productId ? (titles.get(s.productId) ?? null) : null,
      quantity: s.quantity,
    }));
    const plan = planVndyWrites({
      lanes,
      levels: new Map(levels.map((l) => [l.title_id, Number(l.quantity)])),
      changes,
      applied,
      maxQuantity: VNDY_MAX_QUANTITY,
    });
    const names = new Map(levels.map((l) => [l.title_id, l.name]));
    const inLanes = new Set(lanes.flatMap((l) => (l.titleId ? [l.titleId] : [])));
    return {
      writes: plan.writes,
      overMax: plan.overMax.map((t) => names.get(t) ?? t),
      plannedSeq,
      titlesWithoutSlot: levels
        .filter((l) => Number(l.quantity) > 0 && !inLanes.has(l.title_id))
        .map((l) => l.name),
    };
  });
}

async function previousFailures(db: Db, org: string, machineId: string): Promise<number> {
  const rows = await query<{ status: string; error_kind: string | null }>(
    db,
    sql`select status, error_kind from public.vndy_pushes
        where organization_id = ${org}::uuid and machine_id = ${machineId}::uuid
        order by created_at desc, id desc limit 10`,
  );
  let n = 0;
  for (const r of rows) {
    if (r.status !== "failed") break;
    // "Sparat, skickas strax" är inget misslyckat försök.
    if (r.error_kind !== "pending") n += 1;
  }
  return n;
}

async function recordPush(
  db: Db,
  input: {
    id: string;
    org: string;
    sourceId: string;
    machineId: string;
    status: "ok" | "nothing" | "failed";
    lanes: unknown[];
    slotsUpdated: number;
    errorKind: string | null;
    error: string | null;
    /** Vndys väntetid (429 eller skrivgränsen), ms. */
    retryAfterMs?: number | null;
    plannedSeq: number | null;
    actorId: string | null;
    at: Date;
  },
): Promise<void> {
  const attempt =
    input.status === "failed" ? (await previousFailures(db, input.org, input.machineId)) + 1 : 1;
  const next =
    input.status === "failed"
      ? new Date(
          input.at.getTime() +
            Math.max(vndyRetryDelayMs(attempt, input.errorKind), input.retryAfterMs ?? 0),
        ).toISOString()
      : null;
  await db.execute(
    sql`insert into public.vndy_pushes
          (id, organization_id, data_source_id, machine_id, status, lanes, slots_updated,
           error_kind, error, attempt, next_attempt_at, actor_id, planned_seq)
        values (${input.id}::uuid, ${input.org}::uuid, ${input.sourceId}::uuid, ${input.machineId}::uuid,
                ${input.status}, ${JSON.stringify(input.lanes.slice(0, 200))}::jsonb,
                ${input.slotsUpdated}, ${input.errorKind},
                ${input.error ? input.error.slice(0, 300) : null}, ${attempt},
                ${next}::timestamptz, ${input.actorId}::uuid,
                ${input.plannedSeq}::bigint)`,
  );
}

/** Ett fack att skriva: från (Vndys antal vid läsningen) till (målet, 0–999). */
type Write = LaneWrite;

/**
 * Idempotency-Key för ett försök: sändningens id, facket, det gamla och det nya antalet och
 * försöket (0 = första, 1 = efter ett 409). Samma försök ger samma nyckel; ett nytt försök
 * (ett annat gammalt antal eller ett 409 till) en ny.
 */
export function vndyWriteKey(pushId: string, w: Write, round: number): string {
  return `bl_${pushId.replace(/[^A-Za-z0-9]/g, "").slice(0, 32)}_${w.slotNo}_${w.from}_${w.to}_${round}`;
}

/** Facken i loggen (vndy_pushes.lanes). Inga kronor. */
interface LaneLog {
  slotNo: number;
  titleId: string;
  from: number;
  to: number;
  ok: boolean;
  error?: string;
  /** Vndys antal enligt 409. */
  current?: number | null;
}

/** Skickar en automats antal till Vndy. Kastar aldrig; felet står i resultatet. */
async function pushOne(
  db: Db,
  api: VndyApi,
  input: { org: string; source: VndySourceRow; row: VndyMachineRow; deps: VndyPushDeps },
): Promise<MachinePushResult> {
  const now = input.deps.now ?? (() => new Date());
  const { org, source, row } = input;
  // Radens id i vndy_pushes: grunden för nycklarna (Idempotency-Key) i den här sändningen.
  const pushId = randomUUID();
  const base: MachinePushResult = {
    machineId: row.machine_id,
    machineCode: row.code,
    status: "nothing",
    slotsUpdated: 0,
    titlesWithoutSlot: [],
  };
  // En sändning i taget per automat: två samtidiga sändningar skulle båda läsa samma antal.
  const locked = await lockMachine(
    db,
    org,
    row.machine_id,
    pushId,
    input.deps.lockWaitMs ?? LOCK_WAIT_MS,
  ).catch(() => false);
  if (!locked) {
    return {
      ...base,
      status: "error",
      error: "En annan sändning till Vndy pågår för automaten. Appen skickar antalet strax.",
      errorKind: awishKind("busy"),
    };
  }
  const lanesLog: LaneLog[] = [];
  let updated = 0;
  let plannedSeq: number | null = null;
  const sm = { id: row.source_machine_id, externalId: row.external_id, machineId: row.machine_id };
  try {
    await syncVndyMachineTransactions({ db, now }, source, sm, api, { maxPages: 2 });
    const slots = await api.slots(row.external_id);
    // Redan skrivet i den här sändningen, per titel (Vndys antal har med det efter ett 409).
    const applied = new Map<string, number>();
    let plan = await planFor(db, { org, source, row, slots, at: now(), applied });
    plannedSeq = plan.plannedSeq;
    let queue: Write[] = [...plan.writes];
    let round = 0;
    while (queue.length > 0) {
      const w = queue.shift()!;
      const key = vndyWriteKey(pushId, w, round);
      try {
        await writeLane(api, row.external_id, w, key);
        updated += 1;
        applied.set(w.titleId, (applied.get(w.titleId) ?? 0) + (w.to - w.from));
        lanesLog.push({ ...w, ok: true });
      } catch (error) {
        if (error instanceof VndyError && error.kind === "conflict" && round === 0) {
          // Facket ändrades hos Vndy sedan läsningen (oftast ett köp): läs om köpen (köpet
          // blir en order) och facken, gör om planen och försök en gång till med nya nycklar.
          round = 1;
          lanesLog.push({ ...w, ok: false, error: "conflict", current: error.current });
          await syncVndyMachineTransactions({ db, now }, source, sm, api, { maxPages: 1 });
          const fresh = await api.slots(row.external_id);
          // Det som redan skrivits syns i den nya läsningen: historiken räknar det som vårt.
          const written = new Map<number, number>();
          for (const l of lanesLog) {
            if (l.ok) written.set(l.slotNo, (written.get(l.slotNo) ?? 0) + (l.to - l.from));
          }
          plan = await planFor(db, {
            org,
            source,
            row,
            slots: fresh,
            at: now(),
            applied,
            push: { pushId, written },
          });
          plannedSeq = plan.plannedSeq;
          queue = [...plan.writes];
          continue;
        }
        if (error instanceof VndyError && error.kind === "conflict") {
          lanesLog.push({ ...w, ok: false, error: "conflict", current: error.current });
          throw new VndyError(
            "conflict",
            "Facket ändrades i Vndy igen under sändningen (troligen ett köp)",
            409,
            error.current,
            error.code,
          );
        }
        lanesLog.push({
          ...w,
          ok: false,
          error: error instanceof VndyError ? error.kind : "other",
        });
        throw error;
      }
    }
    if (plan.overMax.length > 0) {
      // Titeln skickas inte (Vndy tar högst 999 per fack) och väntar: saldot står kvar.
      throw new VndyError(
        "rejected",
        `Antalet för ${plan.overMax.slice(0, 3).join(", ")} blir över ${VNDY_MAX_QUANTITY} i ett fack och skickas inte. Rätta antalet i appen eller i Vndy`,
      );
    }
    const status = updated > 0 ? "ok" : "nothing";
    await recordPush(db, {
      id: pushId,
      org,
      sourceId: source.id,
      machineId: row.machine_id,
      status,
      lanes: lanesLog,
      slotsUpdated: updated,
      errorKind: null,
      error: null,
      plannedSeq,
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
      id: pushId,
      org,
      sourceId: source.id,
      machineId: row.machine_id,
      status: "failed",
      lanes: lanesLog,
      slotsUpdated: updated,
      errorKind: kind,
      error: message,
      retryAfterMs: error instanceof VndyError ? error.retryAfterMs : null,
      plannedSeq,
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
  } finally {
    await unlockMachine(db, org, row.machine_id, pushId);
    // Sändningen läste facken (planFor sparar dem): prisvakten ser samma läsning direkt, så
    // att ett pris som rättats i Vndy stänger larmet utan att vänta på nästa läsning. Kastar
    // aldrig.
    await checkVndyPrices(db, { org, machineId: row.machine_id, now: now() });
  }
}

/**
 * Ett fack till Vndy. Svarar Vndy inte (timeout, avbruten anslutning) skickas samma anrop med
 * samma nyckel en gång till: Vndy svarar då samma sak om det första gick fram, utan att skriva
 * två gånger. Andra fel (409, 400, 429) skickas aldrig om här.
 */
async function writeLane(api: VndyApi, machineId: string, w: Write, key: string): Promise<void> {
  const input = { quantity: w.to, expected: w.from, idempotencyKey: key };
  try {
    await api.setSlotStock(machineId, w.slotNo, input);
  } catch (error) {
    if (!(error instanceof VndyError) || error.kind !== "network") throw error;
    await api.setSlotStock(machineId, w.slotNo, input);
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

/**
 * Automater som ska skickas till Vndy nu:
 * - den senaste sändningen gick inte fram och väntetiden är slut (högst ett dygn);
 * - eller ändringar i appen (inte skickade, ./stock.ts unsentVndyChanges) som ingen sändning
 *   planerats efter, äldre än VNDY_UNSENT_GRACE_MS (appen hann inte skicka: telefonen
 *   stängdes, en annan sändning pågick, svinn eller ångra).
 */
export async function dueVndyRetries(
  db: Db,
  now: Date,
): Promise<{ organizationId: string; machineId: string }[]> {
  const at = now.toISOString();
  const rows = await query<{ organization_id: string; machine_id: string }>(
    db,
    sql`with latest as (
          select distinct on (organization_id, machine_id) organization_id, machine_id, status,
                 next_attempt_at, created_at
          from public.vndy_pushes
          order by organization_id, machine_id, created_at desc, id desc
        ),
        failed as (
          select p.organization_id, p.machine_id, p.next_attempt_at as due
          from latest p
          where p.status = 'failed'
            and p.next_attempt_at <= ${at}::timestamptz
            and p.created_at > ${at}::timestamptz - make_interval(secs => ${VNDY_RETRY_WINDOW_MS / 1000})
        ),
        unsent as (
          select l.organization_id, l.machine_id, min(e.created_at) as due
          from public.stock_events e
          join public.stock_locations l
            on l.organization_id = e.organization_id and l.id = e.location_id
           and l.machine_id is not null
          where e.source is null and e.kind <> 'sale'
            and e.created_at > ${at}::timestamptz - make_interval(secs => ${VNDY_HOLD_MS / 1000})
            and e.created_at < ${at}::timestamptz - make_interval(secs => ${VNDY_UNSENT_GRACE_MS / 1000})
            and exists (
              select 1 from public.source_machines sm
              join public.data_sources ds
                on ds.organization_id = sm.organization_id and ds.id = sm.data_source_id
              where sm.organization_id = l.organization_id and sm.machine_id = l.machine_id
                and ds.provider = 'vndy' and ds.archived_at is null)
            -- Ingen sändning har planerats efter ändringen (planned_seq, ./stock.ts).
            and not exists (
              select 1 from public.vndy_pushes p
              where p.organization_id = l.organization_id and p.machine_id = l.machine_id
                and (p.planned_seq >= e.seq
                     or (p.planned_seq is null and p.status <> 'failed'
                         and p.created_at > e.created_at)))
            and not exists (
              select 1 from public.stock_events c
              where c.organization_id = e.organization_id and c.location_id = e.location_id
                and c.title_id = e.title_id and c.kind = 'count' and c.source = 'vndy'
                and (c.occurred_at, c.seq) > (e.occurred_at, e.seq))
          group by l.organization_id, l.machine_id
        ),
        due as (
          select organization_id, machine_id, due from failed
          union all
          -- En automat som väntar efter ett fel tas av väntetiden ovan, inte här.
          select u.organization_id, u.machine_id, u.due from unsent u
          where not exists (
            select 1 from latest p
            where p.organization_id = u.organization_id and p.machine_id = u.machine_id
              and p.status = 'failed' and p.next_attempt_at > ${at}::timestamptz)
        )
        select d.organization_id::text as organization_id, d.machine_id::text as machine_id
        from (
          select distinct on (organization_id, machine_id) organization_id, machine_id, due
          from due order by organization_id, machine_id, due
        ) d
        join public.organizations o on o.id = d.organization_id
        where not o.is_demo and o.archived_at is null
        order by d.due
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
  // En klient per token i hela körningen: skrivgränsen hos Vndy (30 per 60 s) räknas samlat.
  const env = deps.env ?? process.env;
  const clients = new Map<string, VndyApi>();
  const connect = (token: string) => {
    let api = clients.get(token);
    if (!api) {
      api = (deps.connect ?? ((t: string) => defaultVndyConnect(t, env)))(token);
      clients.set(token, api);
    }
    return api;
  };
  try {
    const due = await dueVndyRetries(db, now());
    for (const d of due) {
      // Tidsbudgeten gäller klockan, inte den (ev. inskjutna) tiden för försöken.
      if (Date.now() > deps.deadlineAt) break;
      const r = await pushStockToVndy(d.organizationId, [d.machineId], {
        ...deps,
        connect,
        serviceDb: db,
      });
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
          select distinct on (machine_id) machine_id, data_source_id, status, error_kind,
                 created_at, error
          from public.vndy_pushes
          where organization_id = ${org}::uuid
          order by machine_id, created_at desc, id desc
        ) p
        join public.machines m on m.organization_id = ${org}::uuid and m.id = p.machine_id
        where p.status = 'failed' and m.archived_at is null
          -- "Sparat, skickas strax": sändningen pågår normalt just nu.
          and not (p.error_kind = 'pending' and p.created_at > now() - interval '5 minutes')
          -- Bara automater som fortfarande är kopplade till Vndy-källan (annars går den
          -- inte att skicka, och raden skulle stå kvar för alltid).
          and exists (
            select 1 from public.source_machines sm
            join public.data_sources ds
              on ds.organization_id = sm.organization_id and ds.id = sm.data_source_id
            where sm.organization_id = ${org}::uuid and sm.machine_id = p.machine_id
              and sm.data_source_id = p.data_source_id
              and ds.provider = 'vndy' and ds.archived_at is null)
        order by m.code`,
  );
  return rows.map((r) => ({
    machineId: r.machine_id,
    code: r.code,
    failedAt: (r.created_at instanceof Date ? r.created_at : new Date(r.created_at)).toISOString(),
    error: r.error,
  }));
}
