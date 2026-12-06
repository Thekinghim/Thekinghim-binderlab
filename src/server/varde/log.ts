/**
 * Loggar arbete som Binderlab gjort automatiskt (tabellen automation_log), så att sidan
 * Värde kan räkna sparad tid. Skrivs av servern (systemrollen). Ett fel här får aldrig
 * stoppa själva arbetet: loggen är en bonus, inte en del av påfyllningen.
 */

import "server-only";

import { sql } from "drizzle-orm";

import type { Db, Tx } from "@/db/client";

/** Automater som Binderlab satte i Awish (bara de där minst ett fack ändrades). */
export async function logAwishPushes(
  db: Db,
  organizationId: string,
  machines: ReadonlyArray<{ machineId: string; status: string; slotsUpdated: number }>,
): Promise<number> {
  const pushed = machines.filter((m) => m.status === "pushed" && m.slotsUpdated > 0);
  if (pushed.length === 0) return 0;
  try {
    for (const m of pushed) {
      await db.execute(
        sql`insert into public.automation_log (organization_id, kind, machine_id, units)
            values (${organizationId}::uuid, 'awish_push', ${m.machineId}::uuid,
                    ${Math.min(m.slotsUpdated, 10_000)})`,
      );
    }
    return pushed.length;
  } catch (error) {
    console.error("Kunde inte logga Awish-push i automation_log.", error);
    return 0;
  }
}

// ---------------------------------------------------------------------------
// Sändningar till Awish som inte gick fram (runda 2, T1-3)
// ---------------------------------------------------------------------------

type OutcomeRow = { machine_id: string; kind: string; occurred_at: Date | string };

/**
 * Automater som VÄNTAR på Awish: senaste raden av 'awish_push', 'awish_push_failed' och
 * 'awish_push_cleared' är 'awish_push_failed'. Svarar automatens id → när felet uppstod.
 * Läses som systemrollen (Fyll på läser samma sak som användaren genom
 * public.awish_push_pending). `machineIds` begränsar frågan.
 */
export async function pendingAwishPushes(
  db: Db | Tx,
  organizationId: string,
  machineIds?: readonly string[],
): Promise<Map<string, Date>> {
  if (machineIds && machineIds.length === 0) return new Map();
  const only = machineIds
    ? sql`and a.machine_id in (select jsonb_array_elements_text(${JSON.stringify([...machineIds])}::jsonb)::uuid)`
    : sql``;
  const rows = Array.from(
    await db.execute(sql`
      select distinct on (a.machine_id) a.machine_id::text as machine_id, a.kind, a.occurred_at
      from public.automation_log a
      where a.organization_id = ${organizationId}::uuid
        and a.machine_id is not null
        and a.kind in ('awish_push', 'awish_push_failed', 'awish_push_cleared')
        ${only}
      order by a.machine_id, a.occurred_at desc, a.created_at desc, a.id desc`),
  ) as OutcomeRow[];
  const out = new Map<string, Date>();
  for (const r of rows) {
    if (r.kind !== "awish_push_failed") continue;
    out.set(r.machine_id, r.occurred_at instanceof Date ? r.occurred_at : new Date(r.occurred_at));
  }
  return out;
}

/**
 * Markerar automaterna som väntande INNAN en sändning till Awish påbörjas (en rad
 * 'awish_push_failed' för de som inte redan väntar). Stoppas funktionen mitt i sändningen
 * (plattformens tidsgräns) står de kvar som väntande: påfyllningen försvinner inte, och nästa
 * läsning av facken sänker inte saldot till Awishs gamla antal. logAwishPushOutcomes stänger
 * raden när sändningen gick fram. Tiden sätts en millisekund bakåt, så att utfallet alltid
 * blir den senaste raden även i samma transaktion. Kastar aldrig.
 */
export async function markAwishPushesPending(
  db: Db,
  organizationId: string,
  machineIds: readonly string[],
): Promise<void> {
  try {
    for (const machineId of new Set(machineIds)) {
      await db.execute(
        sql`insert into public.automation_log (organization_id, kind, machine_id, units, occurred_at)
            select ${organizationId}::uuid, 'awish_push_failed', ${machineId}::uuid, 0,
                   now() - interval '1 millisecond'
            where coalesce((
                    select a.kind from public.automation_log a
                    where a.organization_id = ${organizationId}::uuid
                      and a.machine_id = ${machineId}::uuid
                      and a.kind in ('awish_push', 'awish_push_failed', 'awish_push_cleared')
                    order by a.occurred_at desc, a.created_at desc, a.id desc
                    limit 1), '') <> 'awish_push_failed'`,
      );
    }
  } catch (error) {
    console.error("Kunde inte markera Awish-sändningar som väntande.", error);
  }
}

/**
 * Sparar utfallet per automat efter ett försök att skicka till Awish:
 * - fel ("error"): en rad 'awish_push_failed', om automaten inte redan väntar,
 * - allt annat för en automat som väntade: en rad 'awish_push_cleared' (försöket gick fram,
 *   eller det fanns inget kvar att skicka). En lyckad sändning med ändrade fack har redan
 *   fått sin 'awish_push'-rad av logAwishPushes och behöver ingen till.
 * Ett fel här stoppar aldrig pushen. Svarar automaterna som väntar efteråt.
 */
export async function logAwishPushOutcomes(
  db: Db,
  organizationId: string,
  machines: ReadonlyArray<{ machineId: string; status: string; slotsUpdated: number }>,
): Promise<string[]> {
  try {
    const ids = [...new Set(machines.map((m) => m.machineId))];
    const pending = await pendingAwishPushes(db, organizationId, ids);
    // Inte kopplad i Awish: inget skickar antalet, ägaren skriver det i Awish själv. Sparas
    // som ett eget läge (inte bara "slutade vänta"), så att det syns i efterhand.
    const manual = machines.filter((m) => m.status === "no_awish_machine").map((m) => m.machineId);
    if (manual.length > 0) await logAwishPushManual(db, organizationId, manual);
    for (const m of machines) {
      const waits = pending.has(m.machineId);
      const kind =
        m.status === "error"
          ? waits
            ? null
            : "awish_push_failed"
          : waits && !(m.status === "pushed" && m.slotsUpdated > 0)
            ? "awish_push_cleared"
            : null;
      if (kind === null) continue;
      // Villkoret kontrolleras igen i samma sats: två försök samtidigt (två telefoner med
      // Fyll på öppet) ska inte ge en rad till efter att det andra redan har skrivit sin.
      const wasFailed = kind === "awish_push_cleared";
      await db.execute(
        sql`insert into public.automation_log (organization_id, kind, machine_id, units)
            select ${organizationId}::uuid, ${kind}, ${m.machineId}::uuid, 0
            where (coalesce((
                     select a.kind from public.automation_log a
                     where a.organization_id = ${organizationId}::uuid
                       and a.machine_id = ${m.machineId}::uuid
                       and a.kind in ('awish_push', 'awish_push_failed', 'awish_push_cleared')
                     order by a.occurred_at desc, a.created_at desc, a.id desc
                     limit 1), '') = 'awish_push_failed') = ${wasFailed}::boolean`,
      );
    }
    return [...(await pendingAwishPushes(db, organizationId)).keys()];
  } catch (error) {
    console.error("Kunde inte logga utfallet av Awish-push i automation_log.", error);
    return [];
  }
}

// ---------------------------------------------------------------------------
// Awish uppdateras inte automatiskt (batch 1)
// ---------------------------------------------------------------------------

/**
 * Påfyllningen sparades, men inget skickar antalet till Awish: automaten är inte kopplad i
 * Awish, eller sändningen är avstängd (ingen webbinloggning, push av). En rad
 * 'awish_push_manual' per automat. Kastar aldrig.
 */
export async function logAwishPushManual(
  db: Db,
  organizationId: string,
  machineIds: readonly string[],
): Promise<void> {
  try {
    for (const machineId of new Set(machineIds)) {
      await db.execute(
        sql`insert into public.automation_log (organization_id, kind, machine_id, units)
            values (${organizationId}::uuid, 'awish_push_manual', ${machineId}::uuid, 0)`,
      );
    }
  } catch (error) {
    console.error("Kunde inte logga att Awish inte uppdateras automatiskt.", error);
  }
}

// ---------------------------------------------------------------------------
// Ångrade påfyllningar som Awish ännu visar (batch 1)
// ---------------------------------------------------------------------------

/** Ångrade pack per automat och titel. */
export interface UndoLine {
  readonly machineId: string;
  readonly titleId: string;
  readonly units: number;
}

/**
 * Ångra efter Klar: Awish kan redan ha fått det påfyllda antalet, och en sändning kan bara
 * höja ett fack. En rad 'awish_undo' per automat och titel, så att nästa läsning av facken
 * inte drar packen ur vårt lager en gång till (stock.ts). Kastar aldrig.
 */
export async function recordAwishUndo(
  db: Db | Tx,
  organizationId: string,
  lines: readonly UndoLine[],
): Promise<void> {
  try {
    for (const l of lines) {
      if (l.units <= 0) continue;
      await db.execute(
        sql`insert into public.automation_log
              (organization_id, kind, machine_id, title_id, units, occurred_at)
            values (${organizationId}::uuid, 'awish_undo', ${l.machineId}::uuid,
                    ${l.titleId}::uuid, ${Math.min(l.units, 10_000)}, clock_timestamp())`,
      );
    }
  } catch (error) {
    console.error("Kunde inte spara ångrad påfyllning för Awish.", error);
  }
}

/** Ångrade pack som Awish ännu visar för en titel, och när den senaste ångringen sparades. */
export interface PendingUndo {
  readonly units: number;
  readonly lastAt: Date;
}

/**
 * Ångrade pack som Awish ännu visar, per titel i automaten: summan av 'awish_undo' efter
 * titelns senaste 'awish_undo_cleared'. Tom när inget väntar.
 */
export async function pendingAwishUndos(
  db: Db | Tx,
  organizationId: string,
  machineId: string,
): Promise<Map<string, PendingUndo>> {
  const rows = Array.from(
    await db.execute(sql`
      select a.title_id::text as title_id, sum(a.units)::int as units,
             max(a.occurred_at) as last_at
      from public.automation_log a
      where a.organization_id = ${organizationId}::uuid
        and a.machine_id = ${machineId}::uuid
        and a.kind = 'awish_undo'
        and a.title_id is not null
        and not exists (
          select 1 from public.automation_log c
          where c.organization_id = a.organization_id and c.machine_id = a.machine_id
            and c.title_id = a.title_id and c.kind = 'awish_undo_cleared'
            and c.occurred_at >= a.occurred_at)
      group by a.title_id`),
  ) as Array<{ title_id: string; units: number | string; last_at: unknown }>;
  const out = new Map<string, PendingUndo>();
  for (const r of rows) {
    if (Number(r.units) <= 0) continue;
    const lastAt = r.last_at instanceof Date ? r.last_at : new Date(String(r.last_at));
    out.set(r.title_id, { units: Number(r.units), lastAt });
  }
  return out;
}

/**
 * Awish visar inte längre de ångrade packen: titlarna väntar inte längre. Tiden är
 * clock_timestamp(), så att en ny 'awish_undo' i samma transaktion hamnar efter.
 */
export async function clearAwishUndos(
  db: Db | Tx,
  organizationId: string,
  machineId: string,
  titleIds: readonly string[],
): Promise<void> {
  for (const titleId of new Set(titleIds)) {
    await db.execute(
      sql`insert into public.automation_log
            (organization_id, kind, machine_id, title_id, units, occurred_at)
          values (${organizationId}::uuid, 'awish_undo_cleared', ${machineId}::uuid,
                  ${titleId}::uuid, 0, clock_timestamp())`,
    );
  }
}
