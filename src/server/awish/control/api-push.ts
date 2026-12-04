/**
 * Plan B för påfyllningen: samma sak som pushMachinesToAwish (web-service.ts) men via
 * Awishs gRPC-API (Products + UpdateProduct, signerat) i stället för webbpanelen.
 *
 * Samma regler: planen kommer från den rena planAwishPush (vi höjer bara, aldrig ner),
 * samma resultat (WebPushResult) och samma loggar (automation_log och väntande automater).
 * Varje automat får en rad i awish_actions (refill_push_api) med utfallet och vem som
 * startade påfyllningen (actorId; annars systemet, t.ex. synken).
 *
 * Bara antalet (current_inventory, och status när den ändras) skickas, aldrig good_id: ett
 * "Byt pack i fack" mellan läsningen och skrivningen skulle annars skrivas över med den
 * gamla varan. Läsning och skrivning per automat görs under organisationens Awish-lås
 * (samma som webbvägen). Ett obekräftat versionsbyte stänger av API-vägen (webbpanelen
 * används i stället).
 *
 * Används när organisationen har valt API under Datakällor (slot_writes_via) OCH
 * signeringen är testad (sign_status 'ok'); annars används webbpanelen (refill-push.ts).
 * Undantag: när webbpanelen inte går att använda (nekad inloggning, öppen brytare, ingen
 * webbinloggning) är API-vägen reserven även i läget Webbpanelen, och då räcker det att
 * signeringen inte har nekats (sign_status inte 'failed'), se apiPushFallbackReady.
 */

import "server-only";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";

import { getServiceDb, type Db } from "@/db/client";
import { isDemoOrganization } from "@/server/demo/guard";
import {
  logAwishPushOutcomes,
  logAwishPushes,
  markAwishPushesPending,
  pendingAwishPushes,
} from "@/server/varde/log";

import { AwishApiError } from "../grpc-client";
import { recordPathResult } from "../health";
import { AwishNotConnectedError, awishSourceOf } from "../marketing";
import type { AwishWebProduct } from "../web-client";
import { machineTitleStock, type MachinePushResult, type WebPushResult } from "../web-service";
import { planAwishPush } from "../web-push";
import { apiFor, awishMachineIdFor, controlContextFor, type ControlDeps } from "./connect";
import { AwishUnknownOutcomeError, controlErrorMessage, isSignError } from "./errors";
import { versionNeedsAck } from "./guard";
import { loadApiState, updateApiState } from "./state";
import { withAwishWriteLockWait } from "./write-lock";
import type { AwishProductDetail } from "./types";

export interface ApiPushDeps extends ControlDeps {
  serviceDb?: Db;
  withPending?: boolean;
  dryRun?: boolean;
  /** Användaren som startade påfyllningen (Fyll på, Drift), annars systemet. */
  actorId?: string | null;
  /**
   * Reserven när webbpanelen inte går att använda (refill-push.ts): signeringen behöver inte
   * vara testad, bara inte nekad (sign_status 'unverified' räcker). Nekar Awish signaturen
   * sparas 'failed' som vanligt, och reserven provas inte igen förrän den fungerar.
   */
  allowUnverifiedSign?: boolean;
  /** Felet från webbpanelen före reserven (sparas som senaste fel i hälsan för "push"). */
  priorError?: unknown;
}

/** WebPushResult plus automaterna där utfallet är okänt (ska inte provas via webben). */
export interface ApiPushResult extends WebPushResult {
  unknownMachineIds: string[];
}

type Row = Record<string, unknown>;

async function query<T extends Row>(db: Db, q: ReturnType<typeof sql>): Promise<T[]> {
  return Array.from(await db.execute(q)) as T[];
}

/** Ett fack ur API:t i webbpanelens form (det planAwishPush tar). */
export function productToWebProduct(p: AwishProductDetail): AwishWebProduct {
  const total = p.channel?.total ?? 0;
  const capacity = p.capacity > 0 ? p.capacity : total > 0 ? total : null;
  return {
    id: Number(p.id),
    goodId: p.goodId !== null && /^\d+$/.test(p.goodId) ? Number(p.goodId) : null,
    goodName: p.goodName,
    status: p.status,
    currentInventory: p.currentInventory,
    capacity,
    channelName: p.channel?.name ? p.channel.name : null,
  };
}

async function machineCodes(
  db: Db,
  organizationId: string,
  machineIds: string[],
): Promise<Map<string, string | null>> {
  if (machineIds.length === 0) return new Map();
  const rows = await query<{ id: string; code: string | null }>(
    db,
    sql`select m.id::text as id, m.code from public.machines m
        where m.organization_id = ${organizationId}::uuid
          and m.id in (select jsonb_array_elements_text(${JSON.stringify(machineIds)}::jsonb)::uuid)`,
  );
  return new Map(rows.map((r) => [r.id, r.code]));
}

async function startAction(
  db: Db,
  orgId: string,
  machineId: string,
  awishMachineId: string,
  slots: number,
  actorId: string | null,
): Promise<string | null> {
  try {
    const [row] = await query<{ id: string }>(
      db,
      sql`insert into public.awish_actions
            (organization_id, actor_id, actor_role, kind, machine_id, awish_machine_id, request,
             idempotency_key, status)
          values (${orgId}::uuid, ${actorId}::uuid,
                  (select coalesce((select m.role::text from public.memberships m
                                    where m.organization_id = ${orgId}::uuid
                                      and m.user_id = ${actorId}::uuid
                                    limit 1), ${actorId ? "user" : "system"})),
                  'refill_push_api', ${machineId}::uuid,
                  ${awishMachineId}, ${JSON.stringify({ slots })}::jsonb, ${randomUUID()},
                  'pending')
          returning id`,
    );
    return row?.id ?? null;
  } catch (error) {
    console.error(
      "[awish] kunde inte logga påfyllning via API",
      error instanceof Error ? error.name : "fel",
    );
    return null;
  }
}

async function finishAction(
  db: Db,
  orgId: string,
  id: string | null,
  status: "ok" | "failed" | "unknown",
  message: string | null,
  errorKind: string | null,
): Promise<void> {
  if (!id) return;
  await db
    .execute(
      sql`update public.awish_actions
          set status = ${status}, awish_message = ${message ? message.slice(0, 300) : null},
              error_kind = ${errorKind}, finished_at = now()
          where organization_id = ${orgId}::uuid and id = ${id}::uuid`,
    )
    .catch(() => undefined);
}

/**
 * Skickar automaternas lager till Awish via API:t. Samma kontrakt som pushMachinesToAwish.
 * En demo anropar aldrig Awish.
 */
export async function pushMachinesViaApi(
  organizationId: string,
  machineIds: readonly string[],
  deps: ApiPushDeps = {},
): Promise<ApiPushResult> {
  const db = deps.serviceDb ?? deps.db ?? getServiceDb();
  const off = (reason: WebPushResult["reason"]): ApiPushResult => ({
    status: "off",
    reason,
    machines: [],
    unknownMachineIds: [],
  });
  if (await isDemoOrganization(db, organizationId)) return off("disabled");
  if (((deps.env ?? process.env).AWISH_CONTROL_DISABLED ?? "").trim().toLowerCase() === "true") {
    return off("disabled");
  }
  const ids = [...new Set(machineIds)].filter(Boolean);
  if (deps.withPending && !deps.dryRun) {
    try {
      for (const id of (await pendingAwishPushes(db, organizationId)).keys()) {
        if (!ids.includes(id)) ids.push(id);
      }
    } catch (error) {
      console.error("Kunde inte läsa väntande Awish-sändningar.", error);
    }
  }
  if (ids.length === 0) return off("no_source");

  let ctx;
  try {
    ctx = await controlContextFor(db, organizationId, { ...deps, db });
  } catch (error) {
    if (error instanceof AwishNotConnectedError) return off("no_credentials");
    throw error;
  }
  // Signering inte testad (eller nekad, för reserven), ingen adress svarar eller ett
  // obekräftat versionsbyte: API-vägen är av, och påfyllningen går via webbpanelen
  // (refill-push.ts).
  const signUsable =
    ctx.state.signStatus === "ok" ||
    (deps.allowUnverifiedSign === true && ctx.state.signStatus === "unverified");
  if (!signUsable || ctx.endpoint === null || versionNeedsAck(ctx.state)) {
    return off("disabled");
  }
  if (!deps.dryRun) {
    // Väntande FÖRE sändningen, som webbvägen: stoppas funktionen mitt i står automaterna
    // kvar som väntande. logAwishPushOutcomes nedan stänger raderna som gick fram.
    await markAwishPushesPending(db, organizationId, ids);
  }

  const codes = await machineCodes(db, organizationId, ids);
  const machines: MachinePushResult[] = [];
  const unknownMachineIds: string[] = [];
  let firstError: unknown = null;
  const api = apiFor(ctx);
  try {
    for (const machineId of ids) {
      const code = codes.get(machineId) ?? null;
      const awishId = await awishMachineIdFor(db, organizationId, machineId);
      if (awishId == null) {
        machines.push({
          machineId,
          machineCode: code,
          status: "no_awish_machine",
          slotsUpdated: 0,
          titlesWithoutSlot: [],
        });
        continue;
      }
      let actionId: string | null = null;
      try {
        const want = await machineTitleStock(db, organizationId, machineId);
        const pushed = await withAwishWriteLockWait(db, organizationId, async () => {
          const read = await api.productDetails(awishId);
          const products = read.map(productToWebProduct);
          const plan = planAwishPush(want, products);
          if (deps.dryRun) return { plan, products, done: 0 };
          if (plan.updates.length > 0) {
            actionId = await startAction(
              db,
              organizationId,
              machineId,
              awishId,
              plan.updates.length,
              deps.actorId ?? null,
            );
          }
          const statusNow = new Map(read.map((p) => [Number(p.id), p.status]));
          let done = 0;
          for (const u of plan.updates) {
            // Planen höjer bara: currentInventory är aldrig lägre än fackets antal nu. Bara
            // antalet (och status när den ändras) skickas, aldrig good_id.
            await api.updateProduct({
              id: String(u.productId),
              ...(statusNow.get(u.productId) !== u.status ? { status: u.status } : {}),
              currentInventory: u.currentInventory,
            });
            done += 1;
          }
          return { plan, products, done };
        });
        const { plan, products, done } = pushed;
        if (deps.dryRun) {
          machines.push({
            machineId,
            machineCode: code,
            status: "nothing",
            slotsUpdated: 0,
            titlesWithoutSlot: plan.titlesWithoutSlot,
            slotsRead: products.length,
            planned: plan.updates.map((u) => ({
              titleName: u.titleName,
              productId: u.productId,
              from: u.previousInventory,
              to: u.currentInventory,
            })),
          });
          continue;
        }
        await finishAction(db, organizationId, actionId, "ok", `${done} fack`, null);
        machines.push({
          machineId,
          machineCode: code,
          status: plan.updates.length > 0 ? "pushed" : "nothing",
          slotsUpdated: plan.updates.length,
          titlesWithoutSlot: plan.titlesWithoutSlot,
          ...(plan.notSent.length > 0 ? { notSent: plan.notSent } : {}),
        });
      } catch (error) {
        firstError ??= error;
        const unknown = error instanceof AwishUnknownOutcomeError;
        if (unknown) unknownMachineIds.push(machineId);
        await finishAction(
          db,
          organizationId,
          actionId,
          unknown ? "unknown" : "failed",
          error instanceof AwishApiError ? (error.technical ?? error.message) : null,
          error instanceof AwishApiError ? error.kind : "unexpected",
        );
        if (isSignError(error)) {
          await updateApiState(db, organizationId, ctx.sourceId, {
            signStatus: "failed",
            signCheckedAt: new Date(),
            signError: controlErrorMessage(error),
          }).catch(() => undefined);
        }
        machines.push({
          machineId,
          machineCode: code,
          status: "error",
          slotsUpdated: 0,
          titlesWithoutSlot: [],
          error: controlErrorMessage(error),
        });
      }
    }
  } finally {
    api.close();
  }

  if (!deps.dryRun) {
    // Hälsan för vägen "push" (Datakällor, vakten), som webbvägen men med route open_api.
    // Bara när Awish faktiskt kontaktades. Kastar aldrig.
    const contacted = machines.filter((m) => m.status !== "no_awish_machine");
    if (contacted.length > 0) {
      const failedOne = contacted.find((m) => m.status === "error");
      await recordPathResult(db, {
        organizationId,
        dataSourceId: ctx.sourceId,
        path: "push",
        route: "open_api",
        ok: failedOne === undefined,
        ...(failedOne
          ? { error: firstError ?? new Error(failedOne.error ?? "fel") }
          : deps.priorError !== undefined && deps.priorError !== null
            ? { error: deps.priorError }
            : {}),
      });
    }
    await logAwishPushes(db, organizationId, machines);
    await logAwishPushOutcomes(
      db,
      organizationId,
      machines.map((m) => ((m.notSent?.length ?? 0) > 0 ? { ...m, status: "error" } : m)),
    );
  }
  return { status: "done", machines, unknownMachineIds };
}

/**
 * Kan API-vägen ta påfyllningen när webbpanelen inte går att använda? Läser bara databasen
 * och miljön (inget anrop till Awish): källan finns, styrningen och reserven är inte
 * avstängda (AWISH_CONTROL_DISABLED, AWISH_PUSH_API_FALLBACK=false), signeringen har inte
 * nekats och inget versionsbyte väntar på kvittering. Adressen (TLS) och inloggningen
 * kontrolleras av pushMachinesViaApi, som svarar "off" om de saknas. Kastar aldrig.
 */
export async function apiPushFallbackReady(
  db: Db,
  organizationId: string,
  env: Record<string, string | undefined> = process.env,
): Promise<boolean> {
  const flag = (name: string) => (env[name] ?? "").trim().toLowerCase();
  if (flag("AWISH_PUSH_API_FALLBACK") === "false") return false;
  if (flag("AWISH_CONTROL_DISABLED") === "true") return false;
  try {
    const source = await awishSourceOf(db, organizationId);
    if (!source || !source.secret_ref) return false;
    const state = await loadApiState(db, organizationId, source.id);
    if (!state) return true;
    return state.signStatus !== "failed" && !versionNeedsAck(state);
  } catch (error) {
    console.error(
      "[awish] kunde inte läsa API-reserven för påfyllningen",
      error instanceof Error ? error.name : "fel",
    );
    return false;
  }
}
