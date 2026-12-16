/**
 * Efter en sparad påfyllning eller inventering i en automat: antalet till Awish (batch 1,
 * "varje påfyllning når Awish, eller säger tydligt att den inte gjorde det").
 *
 * Samma väg för Fyll på, Lager och Att göra:
 * 1. Sparat i Binderlab → markAwishMachinesPending: automater som läses från Awish markeras
 *    som väntande direkt. Stängs telefonen innan sändningen hinner göras tar det automatiska
 *    försöket (cron) den, och nästa läsning av facken sänker inte saldot till Awishs gamla
 *    antal.
 * 2. Sändningen i ett eget anrop (pushSavedMachines), så att Klar svarar direkt och raden
 *    "Skickar till Awish…" sedan blir skickat eller inte.
 * 3. Ångra efter Klar (recordUndoForAwish): Awish kan bara höjas, så ångringen sparas
 *    ('awish_undo') och användaren får veta vad Awish fortfarande visar. En Vndy-automat får
 *    det lägre antalet direkt (pushVndyAfterChange), likaså efter svinn.
 *
 * Testbart utan Next (test/db/b1-pafyllning-awish.test.ts).
 */

import "server-only";

import { sql } from "drizzle-orm";

import { getServiceDb, type Db } from "@/db/client";
import type { SessionUser } from "@/server/access";
import { isDemoFor } from "@/server/demo/guard";
import {
  logAwishPushManual,
  logAwishPushOutcomes,
  markAwishPushesPending,
  recordAwishUndo,
} from "@/server/varde/log";

import { kioskMachineIdSet, pushSavedKioskMachines } from "@/server/kiosk/fill";
import { pushSavedVndyMachines, vndyMachineIdSet } from "@/server/vndy/followup";
import { markVndyMachinesPending, type VndyPushDeps } from "@/server/vndy/push";

import { pushRefillToAwish, type RefillPushDeps } from "./control/refill-push";
import { refillAwishStatus, type AwishPushStatus } from "./push-status";
import { recordAwishPushFailure } from "./web-service";

/** Vem som skickar (rollen är redan kontrollerad av anroparen). */
export interface FollowupActor {
  readonly organizationId: string;
  readonly user: SessionUser;
}

export type FollowupDeps = Omit<RefillPushDeps, "withPending" | "actorId"> & {
  /** Sändningen till Awish; injiceras i tester. */
  readonly push?: typeof pushRefillToAwish;
  /** Sändningen till Vndy för Vndy-automater (testerna ger en låtsasserver). */
  readonly vndy?: Omit<VndyPushDeps, "serviceDb">;
};

/**
 * Automaterna (av `machineIds`) som har lästs från Awish (stock_locations.awish_synced_at).
 * Vndy-automater (src/server/vndy/stock.ts sätter samma tid) och automater med Egen app
 * (src/server/kiosk/stock.ts) räknas inte: de får aldrig Awish-väntan eller Awish-ångring.
 */
async function awishMachines(
  db: Db,
  organizationId: string,
  machineIds: readonly string[],
): Promise<string[]> {
  if (machineIds.length === 0) return [];
  const rows = Array.from(
    await db.execute(sql`
      select l.machine_id::text as machine_id
      from public.stock_locations l
      where l.organization_id = ${organizationId}::uuid
        and l.awish_synced_at is not null
        and not exists (
          select 1 from public.source_machines sm
          join public.data_sources ds
            on ds.organization_id = sm.organization_id and ds.id = sm.data_source_id
          where sm.organization_id = l.organization_id and sm.machine_id = l.machine_id
            and ds.provider = 'vndy' and ds.archived_at is null)
        and not exists (
          select 1 from public.kiosk_devices d
          where d.organization_id = l.organization_id and d.machine_id = l.machine_id
            and d.revoked_at is null)
        and l.machine_id in (
          select jsonb_array_elements_text(${JSON.stringify([...new Set(machineIds)])}::jsonb)::uuid)`),
  ) as Array<{ machine_id: string }>;
  return rows.map((r) => r.machine_id);
}

/**
 * Sparat i Binderlab, inte skickat än: automater som läses från Awish väntar tills
 * sändningen gått fram. Automater kopplade till Vndy får en väntande rad i vndy_pushes
 * (src/server/vndy/push.ts markVndyMachinesPending), så att cron skickar antalet även om
 * telefonen stängs före sändningen. Demo och automater utan Awish eller Vndy markeras aldrig.
 * Kastar aldrig.
 */
export async function markAwishMachinesPending(
  actor: FollowupActor,
  machineIds: readonly string[],
  deps: Pick<FollowupDeps, "serviceDb" | "vndy"> = {},
): Promise<void> {
  try {
    if (machineIds.length === 0) return;
    if (await isDemoFor(actor.user, actor.organizationId)) return;
    const db = deps.serviceDb ?? getServiceDb();
    const ids = await awishMachines(db, actor.organizationId, machineIds);
    if (ids.length > 0) await markAwishPushesPending(db, actor.organizationId, ids);
    await markVndyMachinesPending(db, actor.organizationId, machineIds, deps.vndy?.env);
  } catch (error) {
    console.error("Kunde inte markera påfyllningen som väntande på Awish.", error);
  }
}

/**
 * Svinn eller ångra i en Vndy-automat: antalet till Vndy direkt (en skrivning till Vndy kan
 * både höja och sänka ett fack). Utan det skulle Vndy behålla de gamla packen, och nästa
 * läsning efter kvarhållningen skulle räkna dem som en påfyllning och dra dem ur vårt lager.
 * Bara Vndy-automater (Awish har egna regler för ångra). Kastar aldrig; gick det inte fram
 * väntar automaten och cron försöker igen.
 */
export async function pushVndyAfterChange(
  actor: FollowupActor,
  machineIds: readonly string[],
  deps: Pick<FollowupDeps, "serviceDb" | "vndy"> = {},
): Promise<AwishPushStatus | undefined> {
  try {
    const ids = [...new Set(machineIds)].filter(Boolean);
    if (ids.length === 0) return undefined;
    if (await isDemoFor(actor.user, actor.organizationId)) return undefined;
    const db = deps.serviceDb ?? getServiceDb();
    // Egen app: svinnet blir ett kommando till automaten (src/server/kiosk/fill.ts).
    const kioskIds = await kioskMachineIdSet(db, actor.organizationId, ids);
    const kiosk =
      kioskIds.size > 0
        ? await pushSavedKioskMachines(db, actor.organizationId, [...kioskIds], actor.user.userId)
        : undefined;
    const vndyIds = [...(await vndyMachineIdSet(db, actor.organizationId, ids))].filter(
      (id) => !kioskIds.has(id),
    );
    if (vndyIds.length === 0) return kiosk;
    await markVndyMachinesPending(db, actor.organizationId, vndyIds, deps.vndy?.env);
    return await pushSavedVndyMachines(actor.organizationId, vndyIds, {
      ...deps.vndy,
      serviceDb: db,
      actorId: actor.user.userId,
    });
  } catch (error) {
    console.error("Kunde inte skicka ändringen till Vndy.", error);
    return undefined;
  }
}

/** Beskedet när sändningen inte gick att göra alls. */
const PUSH_FAILED: Omit<AwishPushStatus, "failedMachineIds"> = {
  state: "error",
  kind: "error",
  message: "Kunde inte skicka till Awish just nu. Appen försöker igen själv.",
};

/**
 * Skickar de sparade automaternas antal till Awish (bara de här automaterna, aldrig andra
 * som väntar). Svarar beskedet för Fyll på, Lager och Att göra; undefined när
 * organisationen inte har Awish. Kastar aldrig: ett fel sparas så att det syns och försöks
 * igen.
 */
export async function pushSavedMachines(
  actor: FollowupActor,
  machineIds: readonly string[],
  deps: FollowupDeps = {},
): Promise<AwishPushStatus | undefined> {
  const ids = [...new Set(machineIds)].filter(Boolean);
  if (ids.length === 0) return undefined;
  const orgId = actor.organizationId;
  const db = deps.serviceDb ?? getServiceDb();
  // Demo för kunder: inga anrop till Awish eller Vndy.
  try {
    if (await isDemoFor(actor.user, orgId)) return undefined;
  } catch (error) {
    console.error("Kunde inte skicka påfyllningen till Awish.", error);
    return { ...PUSH_FAILED, failedMachineIds: ids };
  }
  // Automater med Egen app får antalet som ett kommando (src/server/kiosk/fill.ts),
  // automater kopplade till Vndy via Vndy (src/server/vndy/followup.ts), alla andra som förut
  // via Awish.
  const kioskIds = await kioskMachineIdSet(db, orgId, ids);
  const vndyAll = await vndyMachineIdSet(db, orgId, ids);
  const vndyIds = new Set([...vndyAll].filter((id) => !kioskIds.has(id)));
  const awishIds = ids.filter((id) => !vndyIds.has(id) && !kioskIds.has(id));
  const [kiosk, vndy, awish] = await Promise.all([
    kioskIds.size > 0
      ? pushSavedKioskMachines(db, orgId, [...kioskIds], actor.user.userId)
      : Promise.resolve(undefined),
    vndyIds.size > 0
      ? pushSavedVndyMachines(orgId, [...vndyIds], {
          ...deps.vndy,
          serviceDb: db,
          actorId: actor.user.userId,
        })
      : Promise.resolve(undefined),
    awishIds.length > 0 ? pushSavedAwishMachines(orgId, awishIds, actor, db, deps) : undefined,
  ]);
  return combineStatus(combineStatus(awish, vndy), kiosk);
}

/** Awish-delen av pushSavedMachines (automater som inte är kopplade till Vndy). */
async function pushSavedAwishMachines(
  orgId: string,
  ids: string[],
  actor: FollowupActor,
  db: Db,
  deps: FollowupDeps,
): Promise<AwishPushStatus | undefined> {
  try {
    const send = deps.push ?? pushRefillToAwish;
    const pushed = await send(orgId, ids, {
      ...deps,
      withPending: false,
      actorId: actor.user.userId,
    });
    if (pushed.status === "off") {
      // Inget skickar antalet: automaterna slutar vänta (läsningen gäller igen), och
      // avstängd sändning sparas som "Awish uppdateras inte automatiskt".
      await logAwishPushOutcomes(
        db,
        orgId,
        ids.map((machineId) => ({ machineId, status: "nothing", slotsUpdated: 0 })),
      );
      if (pushed.reason !== "no_source") await logAwishPushManual(db, orgId, ids);
    }
    return refillAwishStatus(pushed, ids);
  } catch (error) {
    console.error("Kunde inte skicka påfyllningen till Awish.", error);
    await recordAwishPushFailure(orgId, ids, { serviceDb: db }).catch(() => {});
    return { ...PUSH_FAILED, failedMachineIds: ids };
  }
}

const STATE_RANK: Record<AwishPushStatus["state"], number> = {
  error: 4,
  partial: 3,
  manual: 2,
  sent: 1,
  off: 0,
};

/**
 * Ett besked när en inskickning gällde både Awish- och Vndy-automater: det sämsta läget,
 * båda texterna och alla automater som väntar eller inte uppdateras automatiskt.
 */
function combineStatus(
  a: AwishPushStatus | undefined,
  b: AwishPushStatus | undefined,
): AwishPushStatus | undefined {
  if (!a) return b;
  if (!b) return a;
  const worst = STATE_RANK[a.state] >= STATE_RANK[b.state] ? a : b;
  const list = (x?: string[], y?: string[]) =>
    x || y ? [...new Set([...(x ?? []), ...(y ?? [])])] : undefined;
  const failed = list(a.failedMachineIds, b.failedMachineIds);
  const manual = list(a.manualMachineIds, b.manualMachineIds);
  const notSent = a.notSent || b.notSent ? [...(a.notSent ?? []), ...(b.notSent ?? [])] : undefined;
  return {
    state: worst.state,
    message: `${a.message} ${b.message.replace(/^Sparat( i Binderlab)?\.\s*/, "")}`.trim(),
    ...(a.updatedMachineIds ? { updatedMachineIds: a.updatedMachineIds } : {}),
    ...(failed ? { failedMachineIds: failed } : {}),
    ...(manual ? { manualMachineIds: manual } : {}),
    ...(notSent ? { notSent } : {}),
  };
}

/** En titel som Awish fortfarande visar efter Ångra. */
export interface UndoAwishLine {
  readonly machineId: string;
  readonly machineCode: string;
  readonly titleName: string;
  /** Antalet som Awish visar (saldot nu + de ångrade packen). */
  readonly awishShows: number;
}

/** "Awish visar fortfarande 8 Surging Sparks i BL-001 – rätta facket i Awish." */
export function undoAwishText(lines: readonly UndoAwishLine[]): string | undefined {
  if (lines.length === 0) return undefined;
  const parts = lines.map((l) => `${l.awishShows} ${l.titleName} i ${l.machineCode}`);
  return `Awish visar fortfarande ${parts.join(", ")} – rätta facket i Awish.`;
}

/**
 * Inskick (klient-id) som går att ångra, per automat och titel: läses FÖRE ångringen, så att
 * bara de som ångras nu räknas.
 */
export async function undoableSubmissions(
  organizationId: string,
  clientIds: readonly string[],
  deps: Pick<FollowupDeps, "serviceDb"> = {},
): Promise<Array<{ machineId: string; titleId: string; units: number }>> {
  if (clientIds.length === 0) return [];
  const db = deps.serviceDb ?? getServiceDb();
  const rows = Array.from(
    await db.execute(sql`
      select f.machine_id::text as machine_id, f.title_id::text as title_id,
             sum(e.quantity)::int as units
      from public.field_submissions f
      join public.stock_events e
        on e.organization_id = f.organization_id and e.id = f.stock_event_id
      where f.organization_id = ${organizationId}::uuid
        and f.undone_at is null
        and f.client_id in (
          select jsonb_array_elements_text(${JSON.stringify([...clientIds])}::jsonb)::uuid)
      group by f.machine_id, f.title_id`),
  ) as Array<{ machine_id: string; title_id: string; units: number | string }>;
  return rows
    .map((r) => ({ machineId: r.machine_id, titleId: r.title_id, units: Number(r.units) }))
    .filter((r) => r.units > 0);
}

/**
 * Efter en lyckad ångring: sparar 'awish_undo' för automater som läses från Awish (en
 * sändning kan bara höja ett fack, så Awish har kvar packen) och svarar vad Awish visar.
 * Kastar aldrig.
 */
export async function recordUndoForAwish(
  actor: FollowupActor,
  undone: ReadonlyArray<{ machineId: string; titleId: string; units: number }>,
  deps: Pick<FollowupDeps, "serviceDb" | "vndy"> = {},
): Promise<UndoAwishLine[]> {
  try {
    if (undone.length === 0) return [];
    if (await isDemoFor(actor.user, actor.organizationId)) return [];
    // Vndy-automater: det lägre antalet skickas till Vndy (Vndy kan sänkas).
    await pushVndyAfterChange(
      actor,
      undone.map((u) => u.machineId),
      deps,
    );
    const db = deps.serviceDb ?? getServiceDb();
    const synced = new Set(
      await awishMachines(
        db,
        actor.organizationId,
        undone.map((u) => u.machineId),
      ),
    );
    const lines = undone.filter((u) => synced.has(u.machineId));
    if (lines.length === 0) return [];
    await recordAwishUndo(db, actor.organizationId, lines);
    const rows = Array.from(
      await db.execute(sql`
        select r.machine_id, r.title_id, m.code, t.name,
               coalesce(sl.quantity, 0)::int as quantity
        from jsonb_to_recordset(${JSON.stringify(
          lines.map((l) => ({ machine_id: l.machineId, title_id: l.titleId })),
        )}::jsonb) as r(machine_id uuid, title_id uuid)
        join public.machines m on m.organization_id = ${actor.organizationId}::uuid and m.id = r.machine_id
        join public.titles t on t.organization_id = m.organization_id and t.id = r.title_id
        left join public.stock_locations l
          on l.organization_id = m.organization_id and l.machine_id = m.id
        left join public.stock_levels sl
          on sl.organization_id = m.organization_id and sl.location_id = l.id
         and sl.title_id = r.title_id`),
    ) as Array<{
      machine_id: string;
      title_id: string;
      code: string;
      name: string;
      quantity: number | string;
    }>;
    return rows.map((r) => {
      const units = lines.find((l) => l.machineId === r.machine_id && l.titleId === r.title_id)!;
      return {
        machineId: r.machine_id,
        machineCode: r.code,
        titleName: r.name,
        awishShows: Math.max(0, Number(r.quantity)) + units.units,
      };
    });
  } catch (error) {
    console.error("Kunde inte spara ångringen för Awish.", error);
    return [];
  }
}

/**
 * Inventering i en automat som läses från Awish: räknat färre än saldot (som Awish visade).
 * En sändning kan bara höja ett fack, så Awish har kvar de överskjutande packen. De sparas
 * som en ångring ('awish_undo'), så att nästa läsning inte skriver tillbaka Awishs antal och
 * inte drar skillnaden ur vårt lager. Svarar vad Awish visar. Kastar aldrig.
 */
export async function recordCountForAwish(
  actor: FollowupActor,
  count: { machineId: string; titleId: string; previous: number; counted: number },
  deps: Pick<FollowupDeps, "serviceDb"> = {},
): Promise<UndoAwishLine[]> {
  const units = Math.max(0, count.previous) - count.counted;
  if (units <= 0) return [];
  return recordUndoForAwish(
    actor,
    [{ machineId: count.machineId, titleId: count.titleId, units }],
    deps,
  );
}
