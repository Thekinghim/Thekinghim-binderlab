/**
 * Kapacitet och räknestatus per Vndy-fack (public.vndy_lane_settings, inga kronor).
 *
 * - Vndy vet inte hur många pack som får plats i ett fack. Ägaren, admin eller påfyllaren
 *   skriver in kapaciteten på automatens sida. Synken (./stock.ts) räknar titelns kapacitet
 *   (summan över facken, 0 om något fack saknar den, ./lane-model.ts) till
 *   stock_locations.awish_fill, så att Fyll på visar "Fullt" och "ta med N st".
 *   När inställningen sparas skrivs kapaciteten direkt (`refreshVndyFillCapacity`), utan att
 *   vänta på nästa läsning.
 * - Räknestatusen: 'raknat', 'uppskattat' eller 'behover_raknas'. En inventering av titeln i
 *   automaten (Lager, Fyll på) sätter 'raknat' (eller 'uppskattat') för titelns fack. Ett köp
 *   som Vndy markerar NEEDS_REFUND sätter 'behover_raknas' (./lane-history.ts), och då blir
 *   det en punkt i Att göra: "Räkna fack 51 i BL-007".
 * - Kapaciteten skickas inte till Vndy i den här omgången (PUT …/slots/{n}/par är ett senare
 *   steg, docs/vndy-api.md).
 */

import "server-only";

import { sql } from "drizzle-orm";

import { getServiceDb, type Db, type Tx } from "@/db/client";
import { withUserDbFor } from "@/server/access";
import { requireViewerRole, type Viewer } from "@/server/data/core/loaders";

import {
  isVndyCountStatus,
  VNDY_CAPACITY_MAX,
  vndyTitleCapacity,
  type VndyCountStatus,
} from "./lane-model";
import { query } from "./source";

/** Roller som får ändra kapacitet och räknestatus (påfyllaren också, inga kronor). */
export const LANE_SETTINGS_ROLES = ["owner", "admin", "refiller"] as const;

/** Kapaciteten per fack för automaten (null = okänd). */
export async function laneCapacities(
  tx: Tx | Db,
  org: string,
  machineId: string,
): Promise<Map<number, number | null>> {
  const rows = await query<{ slot_no: number; capacity: number | null }>(
    tx,
    sql`select slot_no, capacity from public.vndy_lane_settings
        where organization_id = ${org}::uuid and machine_id = ${machineId}::uuid`,
  );
  return new Map(
    rows.map((r) => [Number(r.slot_no), r.capacity === null ? null : Number(r.capacity)]),
  );
}

interface FillEntry {
  title_id?: unknown;
  capacity?: unknown;
  slot_nos?: unknown;
  capacity_slot_nos?: unknown;
  [key: string]: unknown;
}

/**
 * Skriver om kapaciteten i automatens awish_fill (bara Vndy-poster, de har slot_nos) från
 * inställningarna nu. Awish-poster lämnas som de är.
 */
export async function refreshVndyFillCapacity(
  db: Db,
  org: string,
  machineId: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const [loc] = await query<{ id: string; fill: unknown }>(
      tx,
      sql`select id::text as id, awish_fill as fill from public.stock_locations
          where organization_id = ${org}::uuid and machine_id = ${machineId}::uuid
          for update`,
    );
    if (!loc || !Array.isArray(loc.fill)) return;
    const capacities = await laneCapacities(tx, org, machineId);
    let changed = false;
    const next = (loc.fill as FillEntry[]).map((f) => {
      if (!f || typeof f !== "object" || !Array.isArray(f.slot_nos)) return f;
      // Alla titelns fack (även fack utan antal i senaste läsningen, ./stock.ts).
      const all = Array.isArray(f.capacity_slot_nos) ? f.capacity_slot_nos : f.slot_nos;
      const slots = all.filter((n): n is number => typeof n === "number");
      const capacity = vndyTitleCapacity(slots, capacities);
      if (capacity === f.capacity) return f;
      changed = true;
      return { ...f, capacity };
    });
    if (!changed) return;
    await tx.execute(
      sql`update public.stock_locations set awish_fill = ${JSON.stringify(next)}::jsonb
          where organization_id = ${org}::uuid and id = ${loc.id}::uuid`,
    );
  });
}

/** Ett fack att spara: utelämnat fält lämnas som det är, null tömmer det. */
export interface LaneSettingInput {
  readonly slotNo: number;
  readonly capacity?: number | null;
  readonly countStatus?: VndyCountStatus | null;
}

export class LaneSettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LaneSettingsError";
  }
}

/** Kontrollerar indata (facknummer, kapacitet 1–999, status). */
export function cleanLaneSettings(input: unknown): {
  machineId: string;
  lanes: LaneSettingInput[];
} {
  const o = (input ?? {}) as { machineId?: unknown; lanes?: unknown };
  const machineId = typeof o.machineId === "string" ? o.machineId : "";
  if (!/^[0-9a-f-]{36}$/i.test(machineId)) throw new LaneSettingsError("Automaten saknas.");
  if (!Array.isArray(o.lanes) || o.lanes.length === 0 || o.lanes.length > 200) {
    throw new LaneSettingsError("Inga fack att spara.");
  }
  const seen = new Set<number>();
  const lanes = o.lanes.map((raw): LaneSettingInput => {
    const l = (raw ?? {}) as { slotNo?: unknown; capacity?: unknown; countStatus?: unknown };
    const slotNo = l.slotNo;
    if (typeof slotNo !== "number" || !Number.isInteger(slotNo) || slotNo < 0 || slotNo > 10000) {
      throw new LaneSettingsError("Ogiltigt facknummer.");
    }
    if (seen.has(slotNo)) throw new LaneSettingsError(`Fack ${slotNo} finns två gånger.`);
    seen.add(slotNo);
    const out: { slotNo: number; capacity?: number | null; countStatus?: VndyCountStatus | null } =
      { slotNo };
    if (l.capacity !== undefined) {
      if (l.capacity === null) out.capacity = null;
      else if (
        typeof l.capacity === "number" &&
        Number.isInteger(l.capacity) &&
        l.capacity >= 1 &&
        l.capacity <= VNDY_CAPACITY_MAX
      ) {
        out.capacity = l.capacity;
      } else {
        throw new LaneSettingsError(
          `Kapaciteten för fack ${slotNo} ska vara 1–${VNDY_CAPACITY_MAX} pack.`,
        );
      }
    }
    if (l.countStatus !== undefined) {
      if (l.countStatus === null || isVndyCountStatus(l.countStatus)) {
        out.countStatus = l.countStatus;
      } else {
        throw new LaneSettingsError("Ogiltig räknestatus.");
      }
    }
    return out;
  });
  return { machineId, lanes };
}

/**
 * Sparar kapacitet och räknestatus för facken, som användaren (RLS: ägare, admin,
 * påfyllare). Skriver sedan om kapaciteten i Fyll på (servern).
 */
export async function saveVndyLaneSettingsFor(
  viewer: Viewer,
  input: unknown,
  deps: { serviceDb?: Db } = {},
): Promise<{ saved: number }> {
  await requireViewerRole(viewer, LANE_SETTINGS_ROLES);
  const { machineId, lanes } = cleanLaneSettings(input);
  const org = viewer.organization.id;
  await withUserDbFor(viewer.user, async (tx) => {
    const [machine] = await query<{ id: string }>(
      tx,
      sql`select id::text as id from public.machines
          where organization_id = ${org}::uuid and id = ${machineId}::uuid`,
    );
    if (!machine) throw new LaneSettingsError("Automaten finns inte.");
    for (const l of lanes) {
      const setCapacity = l.capacity !== undefined;
      const setStatus = l.countStatus !== undefined;
      const capacity = l.capacity ?? null;
      const status = l.countStatus ?? null;
      const reason = status === null ? null : "manuell";
      // Ett fält som inte skickades lämnas som det är; statusens orsak ändras bara när
      // statusen ändras (då sätter databasen också tid och person).
      await tx.execute(
        sql`insert into public.vndy_lane_settings
              (organization_id, machine_id, slot_no, capacity, count_status, count_reason)
            values (${org}::uuid, ${machineId}::uuid, ${l.slotNo}, ${capacity}::int,
                    ${status}::text, ${reason}::text)
            on conflict (organization_id, machine_id, slot_no) do update
              set capacity = case when ${setCapacity} then excluded.capacity
                                  else vndy_lane_settings.capacity end,
                  count_status = case when ${setStatus} then excluded.count_status
                                      else vndy_lane_settings.count_status end,
                  count_reason = case when ${setStatus}
                                        and excluded.count_status
                                            is distinct from vndy_lane_settings.count_status
                                      then excluded.count_reason
                                      else vndy_lane_settings.count_reason end`,
      );
    }
  });
  await refreshVndyFillCapacity(deps.serviceDb ?? getServiceDb(), org, machineId);
  return { saved: lanes.length };
}

/**
 * Efter en inventering av titeln i automaten (Lager, Fyll på): titelns Vndy-fack blir
 * 'raknat', eller 'uppskattat' när antalet var en uppskattning. Facken tas ur automatens
 * awish_fill (bara Vndy-poster har slot_nos; en Awish-automat ändras inte). Körs i
 * användarens transaktion; går det inte (en roll utan rätt) stoppas inte inventeringen.
 */
export async function markVndyLanesAfterCount(
  tx: Tx,
  input: { orgId: string; machineId: string; titleId: string; estimate?: boolean },
): Promise<number> {
  const [loc] = await query<{ fill: unknown }>(
    tx,
    sql`select awish_fill as fill from public.stock_locations
        where organization_id = ${input.orgId}::uuid and machine_id = ${input.machineId}::uuid`,
  );
  if (!loc || !Array.isArray(loc.fill)) return 0;
  const entry = (loc.fill as FillEntry[]).find((f) => f && f.title_id === input.titleId);
  // Alla titelns fack (även ett fack utan antal i senaste läsningen).
  const all = Array.isArray(entry?.capacity_slot_nos) ? entry.capacity_slot_nos : entry?.slot_nos;
  const slots = Array.isArray(all)
    ? all.filter((n): n is number => typeof n === "number" && Number.isInteger(n))
    : [];
  if (slots.length === 0) return 0;
  const status: VndyCountStatus = input.estimate ? "uppskattat" : "raknat";
  try {
    await tx.transaction(async (sp) => {
      await sp.execute(
        sql`insert into public.vndy_lane_settings
              (organization_id, machine_id, slot_no, count_status, count_reason)
            select ${input.orgId}::uuid, ${input.machineId}::uuid, (e #>> '{}')::int,
                   ${status}, 'inventering'
            from jsonb_array_elements(${JSON.stringify(slots)}::jsonb) e
            on conflict (organization_id, machine_id, slot_no) do update
              set count_status = excluded.count_status, count_reason = excluded.count_reason`,
      );
    });
  } catch (error) {
    console.error(
      "[vndy] räknestatusen kunde inte sparas:",
      error instanceof Error ? error.name : error,
    );
    return 0;
  }
  return slots.length;
}

/** En automat med fack som behöver räknas (Att göra). */
export interface VndyToCount {
  readonly machineId: string;
  readonly code: string;
  readonly slotNos: readonly number[];
}

/** Fack som behöver räknas, per automat (ägare, admin, påfyllare; andra får inget). */
export async function loadVndyToCountFor(viewer: Viewer): Promise<VndyToCount[]> {
  const role = await requireViewerRole(viewer, LANE_SETTINGS_ROLES).catch(() => null);
  if (!role) return [];
  const rows = await withUserDbFor(viewer.user, (tx) =>
    query<{ machine_id: string; code: string; slots: number[] }>(
      tx,
      sql`select m.id::text as machine_id, m.code,
                 array_agg(s.slot_no order by s.slot_no) as slots
          from public.vndy_lane_settings s
          join public.machines m on m.organization_id = s.organization_id and m.id = s.machine_id
          where s.organization_id = ${viewer.organization.id}::uuid
            and s.count_status = 'behover_raknas' and m.archived_at is null
          group by m.id, m.code
          order by m.code`,
    ),
  );
  return rows.map((r) => ({
    machineId: r.machine_id,
    code: r.code,
    slotNos: (r.slots ?? []).map(Number),
  }));
}

/** Som loadVndyToCountFor, men ett fel ger en tom lista (raden får inte fälla sidan). */
export async function loadVndyToCountSafe(viewer: Viewer): Promise<VndyToCount[]> {
  try {
    return await loadVndyToCountFor(viewer);
  } catch (error) {
    console.error("[vndy] fack att räkna kunde inte läsas:", error);
    return [];
  }
}
