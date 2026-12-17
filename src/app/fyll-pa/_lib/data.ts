/**
 * Laddaren för Fyll på: automaterna, saldot i dem, packen i våra egna lager (Hemma,
 * Kontoret …, och automaternas "Fylls på från") och senaste Awish-läsningen. Som användaren med RLS efter rollkontroll mot databasen (ägare, admin,
 * påfyllare). Bara antal, aldrig belopp. Testbar utan Next (test/db/fyll-pa.test.ts).
 */

import "server-only";

import { and, count, eq, gte, isNotNull, isNull, lte, or, sql } from "drizzle-orm";

import { connectivityView } from "@/analytics/health";
import { isMine } from "@/analytics/team";
import { retiredPairs } from "@/analytics/todos";
import type { Tx } from "@/db/client";
import * as s from "@/db/schema";
import { addDays } from "@/domain";
import { requireRoleFor, withUserDbFor } from "@/server/access";
import { loadConnectivity, loadMachinePower } from "@/server/alerts/inputs";
import { querySlotPeriods } from "@/server/data/assortment";
import { businessToday, type Viewer } from "@/server/data/core/loaders";
import { queryRefillSources, type RefillSources } from "@/server/data/core/places";
import { mysteryBatchSql } from "@/server/data/core/queries";
import { FIELD_REFILL_ROLES } from "@/server/data/field-refills";
import { preliminaryQuantity } from "@/domain/preliminary-stock";
import {
  canSeePreliminaryStock,
  queryUnregisteredSales,
} from "@/server/data/core/preliminary-stock";
import { cityLabel, storeNameLabel } from "@/lib/format";
import { machineLookOf, type MachineLook } from "@/lib/machine-look";
import { queryResponsibles } from "@/server/data/team";
import { isVndyCountStatus, type VndyCountStatus } from "@/server/vndy/lane-model";

import {
  fillMachines,
  pairKey,
  SALES_WINDOW_DAYS,
  type AwishFillEntry,
  type FillMachine,
  type FillRecipe,
} from "./model";

export interface FillData {
  /** Automaterna; radernas `home` är standardlagrets saldo (webbläsaren räknar om för valt lager). */
  readonly machines: FillMachine[];
  /** Lagren, saldot per lager och automaternas "Fylls på från". */
  readonly sources: RefillSources;
  readonly hasWarehouse: boolean;
  /** Sant när någon automat har en annan ansvarig än jag ("Mina" visas då). */
  readonly hasOthers: boolean;
  /**
   * Mystery packs: gällande innehåll per titel (titelns id → innehållet), för frågan
   * "Packade du en omgång?" när de färdiga packen inte räcker i lagret man fyller från.
   */
  readonly recipes: Readonly<Record<string, FillRecipe>>;
  /**
   * Automater som väntar på Awish: senaste sändningen efter en påfyllning gick inte fram
   * (automatens id → när felet uppstod, ISO). Raden "Awish fick inte antalen för BL-003".
   */
  readonly awishPending: Readonly<Record<string, string>>;
  /**
   * Ångrade påfyllningar (eller Räkna om till färre) som Awish fortfarande visar, per automat:
   * "Awish visar fortfarande 10 Surging Sparks – rätta facket i Awish." En sändning kan bara
   * höja ett fack, så ägaren rättar det i Awish. Saknas = inget väntar.
   */
  readonly awishUndo?: Readonly<Record<string, string>>;
  /**
   * Automater i butiker som stänger av strömmen på natten (stores.power_*): skärmen visar
   * nya antal först när automaten startats om, så Fyll på påminner om det efter en
   * påfyllning som skickats till Awish. Saknas = ingen.
   */
  readonly restartAfterPush?: readonly string[];
  /**
   * V2: butiken där automaten står i dag (adress, kontakt, strömtider), per automat. Visas
   * överst i Fyll på ("Kör dit", "Ring"). Kontaktuppgifterna syns för alla roller som fyller på.
   * Saknas i en sparad sida från en äldre version.
   */
  readonly stores?: Readonly<Record<string, FillStore>>;
  /**
   * V2: automatens utseende (machines.appearance) per automat, för bilden av automaten i
   * listan. Saknas = svart med stjärnor (och i en sparad sida från en äldre version).
   */
  readonly looks?: Readonly<Record<string, MachineLook>>;
}

/** Butiken vid automaten (V2): det påfyllaren behöver för att komma dit och in. */
export interface FillStore {
  readonly name: string;
  readonly address: string | null;
  readonly city: string | null;
  readonly phone: string | null;
  readonly contactName: string | null;
  readonly lat: number | null;
  readonly lng: number | null;
  /** "21:00"–"08:00", null = alltid på. */
  readonly power: { readonly off: string; readonly on: string } | null;
}

/**
 * Automaterna som väntar på Awish eller Vndy (public.awish_push_pending och
 * public.vndy_push_pending, som användaren): sändningen av antalet har inte gått fram.
 */
async function queryAwishPending(tx: Tx, orgId: string): Promise<Record<string, string>> {
  const result = await tx.execute(
    sql`select machine_id::text as machine_id, failed_at
        from public.awish_push_pending(${orgId}::uuid)
        union all
        select machine_id::text as machine_id, failed_at
        from public.vndy_push_pending(${orgId}::uuid)`,
  );
  const out: Record<string, string> = {};
  for (const r of Array.from(result) as { machine_id: string; failed_at: Date | string }[]) {
    const at = r.failed_at instanceof Date ? r.failed_at : new Date(r.failed_at);
    out[r.machine_id] = Number.isFinite(at.getTime()) ? at.toISOString() : "";
  }
  return out;
}

/** Ångringar som Awish ännu visar (public.awish_undo_pending, som användaren), per automat. */
async function queryAwishUndo(tx: Tx, orgId: string): Promise<Record<string, string>> {
  const result = await tx.execute(
    sql`select p.machine_id::text as machine_id, t.name,
               (p.units + greatest(coalesce(sl.quantity, 0), 0))::int as shows
        from public.awish_undo_pending(${orgId}::uuid) p
        join public.titles t on t.organization_id = ${orgId}::uuid and t.id = p.title_id
        left join public.stock_locations l
          on l.organization_id = ${orgId}::uuid and l.machine_id = p.machine_id
        left join public.stock_levels sl
          on sl.organization_id = ${orgId}::uuid and sl.location_id = l.id
         and sl.title_id = p.title_id
        order by t.name`,
  );
  const by = new Map<string, string[]>();
  for (const r of Array.from(result) as { machine_id: string; name: string; shows: number }[]) {
    by.set(r.machine_id, [...(by.get(r.machine_id) ?? []), `${Number(r.shows)} ${r.name}`]);
  }
  return Object.fromEntries(
    [...by].map(([id, parts]) => [
      id,
      `Awish visar fortfarande ${parts.join(", ")} – rätta facket i Awish.`,
    ]),
  );
}

/** Gällande innehåll (senaste versionen) per aktiv egen produkt, med delarna. Bara antal. */
async function queryFillRecipes(tx: Tx, orgId: string): Promise<Record<string, FillRecipe>> {
  const result = await tx.execute(
    sql`select r.id::text as recipe_id, r.title_id::text as title_id, r.batch_size,
               coalesce((select jsonb_agg(jsonb_build_object(
                           'titleId', i.component_title_id, 'quantity', i.quantity)
                           order by i.position)
                         from public.mystery_recipe_items i
                         where i.organization_id = r.organization_id and i.recipe_id = r.id),
                        '[]'::jsonb) as items
        from public.mystery_recipes r
        join public.titles t on t.organization_id = r.organization_id and t.id = r.title_id
        where r.organization_id = ${orgId}::uuid
          and t.own_product and t.archived_at is null and t.merged_into_id is null
          and r.version = (select max(r2.version) from public.mystery_recipes r2
                           where r2.organization_id = r.organization_id
                             and r2.title_id = r.title_id)`,
  );
  const out: Record<string, FillRecipe> = {};
  for (const r of Array.from(result) as Record<string, unknown>[]) {
    const raw: unknown = typeof r.items === "string" ? JSON.parse(r.items) : r.items;
    const items = Array.isArray(raw) ? (raw as { titleId: string; quantity: number }[]) : [];
    out[String(r.title_id)] = {
      recipeId: String(r.recipe_id),
      batchSize: Number(r.batch_size),
      items: items.map((i) => ({ titleId: String(i.titleId), quantity: Number(i.quantity) })),
    };
  }
  return out;
}

function cleanFill(raw: unknown): AwishFillEntry[] | null {
  if (!Array.isArray(raw)) return null;
  const out: AwishFillEntry[] = [];
  for (const e of raw) {
    if (typeof e !== "object" || e === null) continue;
    const r = e as Record<string, unknown>;
    if (typeof r.title_id !== "string") continue;
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : 0);
    out.push({
      title_id: r.title_id,
      units: n(r.units),
      capacity: n(r.capacity),
      channels: n(r.channels),
      empty: n(r.empty),
      // Vndy: facknumren (bilden av automaten ritar titeln i just de facken).
      ...(Array.isArray(r.slot_nos)
        ? {
            slot_nos: r.slot_nos.filter((v): v is number => Number.isInteger(v)),
            empty_slot_nos: Array.isArray(r.empty_slot_nos)
              ? r.empty_slot_nos.filter((v): v is number => Number.isInteger(v))
              : [],
          }
        : {}),
    });
  }
  return out;
}

/** Awish kanal → titel ({"A3": title_id}), bara strängar. */
function cleanChannels(raw: unknown): Record<string, string> | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string" && v) out[k] = v;
  }
  return out;
}

export async function loadFillDataFor(viewer: Viewer, now: Date = new Date()): Promise<FillData> {
  const role = await requireRoleFor(viewer.user, viewer.organization.id, FIELD_REFILL_ROLES);
  const orgId = viewer.organization.id;
  const today = businessToday(now, viewer.organization.timezone);
  const yesterday = addDays(today, -1);
  const windowStart = addDays(yesterday, -(SALES_WINDOW_DAYS - 1));
  return withUserDbFor(viewer.user, async (tx) => {
    const [
      machines,
      placements,
      locations,
      levels,
      titles,
      periods,
      sources,
      sales,
      responsibles,
      recipes,
      awishPending,
    ] = await Promise.all([
      tx
        .select({
          id: s.machines.id,
          code: s.machines.code,
          name: s.machines.name,
          appearance: s.machines.appearance,
        })
        .from(s.machines)
        // Testmaskiner fylls inte på genom appen: de står aldrig i Fyll på.
        .where(
          and(
            eq(s.machines.organizationId, orgId),
            isNull(s.machines.archivedAt),
            eq(s.machines.isTest, false),
          ),
        ),
      tx
        .select({
          machineId: s.machinePlacements.machineId,
          storeName: s.stores.name,
          powerOn: s.stores.powerOnTime,
          powerOff: s.stores.powerOffTime,
          address: s.stores.address,
          city: s.stores.city,
          phone: s.stores.phone,
          contactName: s.stores.contactName,
          latitude: s.stores.latitude,
          longitude: s.stores.longitude,
        })
        .from(s.machinePlacements)
        .innerJoin(
          s.stores,
          and(
            eq(s.stores.organizationId, s.machinePlacements.organizationId),
            eq(s.stores.id, s.machinePlacements.storeId),
          ),
        )
        .where(
          and(
            eq(s.machinePlacements.organizationId, orgId),
            lte(s.machinePlacements.validFrom, today),
            or(isNull(s.machinePlacements.validTo), gte(s.machinePlacements.validTo, today)),
          ),
        ),
      tx
        .select({
          id: s.stockLocations.id,
          machineId: s.stockLocations.machineId,
          syncedAt: s.stockLocations.awishSyncedAt,
          fill: s.stockLocations.awishFill,
          channels: s.stockLocations.awishChannels,
        })
        .from(s.stockLocations)
        .where(
          and(eq(s.stockLocations.organizationId, orgId), isNull(s.stockLocations.archivedAt)),
        ),
      tx
        .select({
          locationId: s.stockLevels.locationId,
          titleId: s.stockLevels.titleId,
          quantity: s.stockLevels.quantity,
        })
        .from(s.stockLevels)
        .where(eq(s.stockLevels.organizationId, orgId)),
      tx
        .select({
          id: s.titles.id,
          name: s.titles.name,
          // Mystery pack: pack per omgång (fylls bara på när facket är tomt).
          batch: sql<number | null>`${mysteryBatchSql("titles")}`,
        })
        .from(s.titles)
        .where(
          and(
            eq(s.titles.organizationId, orgId),
            isNull(s.titles.archivedAt),
            isNull(s.titles.mergedIntoId),
          ),
        ),
      querySlotPeriods(tx, orgId),
      queryRefillSources(tx, orgId),
      // Sålda pack per automat och titel de senaste 14 hela dagarna (försäljningshändelserna i
      // automaternas lager; påfyllaren får läsa dem men inte orderna).
      tx
        .select({
          locationId: s.stockEvents.locationId,
          titleId: s.stockEvents.titleId,
          n: count(),
        })
        .from(s.stockEvents)
        .where(
          and(
            eq(s.stockEvents.organizationId, orgId),
            eq(s.stockEvents.kind, "sale"),
            gte(s.stockEvents.businessDate, windowStart),
            lte(s.stockEvents.businessDate, yesterday),
          ),
        )
        .groupBy(s.stockEvents.locationId, s.stockEvents.titleId),
      queryResponsibles(tx, orgId),
      queryFillRecipes(tx, orgId),
      queryAwishPending(tx, orgId),
    ]);
    // Ångringar som Awish ännu visar: i en egen savepoint, så att ett fel här aldrig fäller
    // hela Fyll på.
    const awishUndo = await tx
      .transaction((sp) => queryAwishUndo(sp, orgId))
      .catch((error: unknown) => {
        console.error("[fyll-pa] ångringar som Awish visar", error);
        return {} as Record<string, string>;
      });
    // TILLFÄLLIGT: köp som Awish inte registrerat (Preliminärt saldo). Efter de andra
    // frågorna: den går i en egen savepoint i transaktionen.
    const unregisteredSales = canSeePreliminaryStock(role)
      ? await queryUnregisteredSales(tx, orgId)
      : [];

    const storeOf = new Map(placements.map((p) => [p.machineId, p.storeName]));
    const byLocation = new Map(
      locations.filter((l) => l.machineId !== null).map((l) => [l.id, l.machineId as string]),
    );
    const locationOf = new Map(
      locations.filter((l) => l.machineId !== null).map((l) => [l.machineId as string, l]),
    );
    const machineStock = new Map<string, number>();
    // Raderna räknas mot standardlagret; webbläsaren byter till automatens valda lager.
    const home = new Map(
      Object.entries(sources.defaultPlaceId ? (sources.stock[sources.defaultPlaceId] ?? {}) : {}),
    );
    // TILLFÄLLIGT (Preliminärt saldo): automatens saldo minus köp som Awish inte registrerat,
    // så att "fyll på" räknas från det preliminära antalet.
    const unregistered = new Map<string, number>();
    for (const g of unregisteredSales) {
      const machineId = byLocation.get(g.locationId);
      if (!machineId || g.unregistered <= 0) continue;
      const k = pairKey(machineId, g.titleId);
      unregistered.set(k, (unregistered.get(k) ?? 0) + g.unregistered);
    }
    for (const l of levels) {
      const machineId = byLocation.get(l.locationId);
      if (!machineId) continue;
      const k = pairKey(machineId, l.titleId);
      machineStock.set(k, preliminaryQuantity(Number(l.quantity), unregistered.get(k) ?? 0));
    }
    const sold = new Map<string, number>();
    for (const r of sales) {
      const machineId = byLocation.get(r.locationId);
      if (!machineId) continue;
      const k = pairKey(machineId, r.titleId);
      sold.set(k, (sold.get(k) ?? 0) + Number(r.n));
    }
    const me = viewer.user.userId;
    const current = new Set<string>();
    for (const p of periods) {
      if (p.validFrom <= today && (p.validTo === null || p.validTo >= today)) {
        current.add(pairKey(p.machineId, p.titleId));
      }
    }

    // Vndy: räknestatus per fack (inga kronor; påfyllaren läser tabellen).
    const laneRows = await tx
      .select({
        machineId: s.vndyLaneSettings.machineId,
        slotNo: s.vndyLaneSettings.slotNo,
        countStatus: s.vndyLaneSettings.countStatus,
      })
      .from(s.vndyLaneSettings)
      .where(
        and(
          eq(s.vndyLaneSettings.organizationId, orgId),
          isNotNull(s.vndyLaneSettings.countStatus),
        ),
      );
    const laneStatus = new Map<string, Record<number, VndyCountStatus>>();
    for (const r of laneRows) {
      if (!isVndyCountStatus(r.countStatus)) continue;
      const m = laneStatus.get(r.machineId) ?? {};
      m[r.slotNo] = r.countStatus;
      laneStatus.set(r.machineId, m);
    }

    // Egen app: automater med fack i Binderlab (påfyllaren läser facken, inga kronor).
    const kioskRows = Array.from(
      await tx.execute(
        sql`select distinct machine_id::text as machine_id from public.kiosk_slots
            where organization_id = ${orgId}::uuid and archived_at is null`,
      ),
    ) as { machine_id: string }[];
    const kioskMachines = new Set(kioskRows.map((r) => r.machine_id));

    const list = fillMachines({
      machines: machines.map((m) => {
        const loc = locationOf.get(m.id);
        return {
          id: m.id,
          code: m.code,
          name: m.name,
          storeName: storeOf.get(m.id) ?? null,
          syncedAt: loc?.syncedAt ? loc.syncedAt.toISOString() : null,
          fill: cleanFill(loc?.fill ?? null),
          channels: cleanChannels(loc?.channels ?? null),
          mine: isMine(responsibles.get(m.id), me),
          ...(laneStatus.has(m.id) ? { laneStatus: laneStatus.get(m.id) } : {}),
          ...(kioskMachines.has(m.id) ? { kiosk: true } : {}),
        };
      }),
      titles: new Map(titles.map((t) => [t.id, t.name])),
      machineStock,
      home,
      current,
      retired: retiredPairs(periods, today),
      sold,
      mystery: new Map(
        titles.flatMap((t) => (t.batch === null ? [] : [[t.id, Number(t.batch)] as const])),
      ),
      unregistered,
    });
    return {
      machines: list,
      sources,
      hasWarehouse: sources.places.length > 0,
      hasOthers: list.some((m) => !m.mine),
      recipes,
      awishPending,
      ...(Object.keys(awishUndo).length > 0 ? { awishUndo } : {}),
      looks: Object.fromEntries(machines.map((m) => [m.id, machineLookOf(m.appearance)])),
      restartAfterPush: placements
        .filter((p) => p.powerOn !== null && p.powerOff !== null)
        .map((p) => p.machineId),
      stores: Object.fromEntries(
        placements.map((p) => [
          p.machineId,
          {
            // Visningsform: orten med stor bokstav, även i namnet (src/lib/format.ts).
            name: storeNameLabel(p.storeName, p.city),
            address: p.address?.trim() || null,
            city: cityLabel(p.city),
            phone: p.phone?.trim() || null,
            contactName: p.contactName?.trim() || null,
            lat: p.latitude ?? null,
            lng: p.longitude ?? null,
            power:
              p.powerOff && p.powerOn
                ? { off: p.powerOff.slice(0, 5), on: p.powerOn.slice(0, 5) }
                : null,
          } satisfies FillStore,
        ]),
      ),
    };
  });
}

/** Automatens läge i Fyll på: offline, eller strömmen av enligt butikens tider just nu. */
export type FillLink = "offline" | "power_off";

/**
 * Automater som är offline eller har strömmen av just nu (automatens id → läget), för
 * märket i Fyll på. Bara de; online och okänt saknas. Som användaren efter rollkontroll.
 */
export async function loadFillLinksFor(
  viewer: Viewer,
  now: Date = new Date(),
): Promise<Record<string, FillLink>> {
  await requireRoleFor(viewer.user, viewer.organization.id, FIELD_REFILL_ROLES);
  const orgId = viewer.organization.id;
  const today = businessToday(now, viewer.organization.timezone);
  const [connectivity, power] = await withUserDbFor(viewer.user, (tx) =>
    Promise.all([loadConnectivity(tx, orgId), loadMachinePower(tx, orgId, today)]),
  );
  const out: Record<string, FillLink> = {};
  for (const c of connectivity) {
    const view = connectivityView({ ...c, power: power.get(c.machineId) ?? null }, now);
    if (view.state === "offline" || view.state === "power_off") out[c.machineId] = view.state;
  }
  return out;
}
