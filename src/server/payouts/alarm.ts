/**
 * Larm när en utbetalning från Nayax inte går att räkna (omräkningen i ./allocate.ts ger
 * fel för den, eller hela omräkningen föll). Förr hamnade felen bara i en lista som ingen
 * visade eller sparade, och utbetalningen stod utan uträkning utan att någon märkte det.
 *
 * Ett larm (public.alerts, typen job_failed, nyckeln "payout_allocation:<org>") öppnas när
 * minst en utbetalning saknar uträkning på grund av ett fel, räknas upp vid nästa omräkning
 * med samma fel och stängs när omräkningen går igenom utan fel. Det aviseras bara till ägare
 * och admin.
 *
 * Texten säger bara hur många utbetalningar det gäller, aldrig belopp eller felets text
 * (larmen syns för fler roller än Utbetalningar; felet visas på sidan, som bara ägare och
 * admin ser). Demoorganisationer får inget larm. Kastar aldrig: larmet får inte stoppa sidan
 * eller jobbet.
 */

import "server-only";

import { sql } from "drizzle-orm";

import { getServiceDb, type Db } from "@/db/client";
import { raiseAndNotify, safely } from "@/server/monitoring/failures";
import { resolveSystemAlert } from "@/server/monitoring/system-alerts";

export function allocationAlarmKey(orgId: string): string {
  return `payout_allocation:${orgId}`;
}

/** Titeln på larmet (antal utbetalningar, inga belopp). */
export function allocationAlarmTitle(count: number): string {
  return count === 1
    ? "En utbetalning från Nayax kunde inte räknas"
    : `${count} utbetalningar från Nayax kunde inte räknas`;
}

/**
 * Öppnar, räknar upp eller stänger larmet efter en omräkning. `failed` = antalet
 * utbetalningar som inte gick att räkna (0 stänger larmet). Kör som systemet (larm skrivs
 * aldrig av användaren, se system-alerts.ts).
 */
export async function syncAllocationAlarm(
  orgId: string,
  failed: number,
  now: Date,
  db: Db = getServiceDb(),
): Promise<void> {
  await safely(
    "larm för utbetalningarnas uträkning",
    async () => {
      const key = allocationAlarmKey(orgId);
      if (failed === 0) {
        await resolveSystemAlert(db, orgId, key, now);
        return;
      }
      const [org] = Array.from(
        await db.execute(sql`select is_demo from public.organizations where id = ${orgId}::uuid`),
      ) as { is_demo: boolean }[];
      if (!org || org.is_demo) return;
      await raiseAndNotify(
        db,
        {
          organizationId: orgId,
          kind: "job_failed",
          key,
          severity: "warning",
          title: allocationAlarmTitle(failed),
          detail:
            "Utbetalningen saknar uträkning, så ingen ser vad butikerna, partnern och momsen ska ha från den. Öppna Utbetalningar för att se varför och rätta det.",
          rule: "Larm när en utbetalning från Nayax inte går att räkna. Stängs när alla utbetalningar har räknats.",
          link: "/pengar/utbetalningar",
          figures: [{ key: "failed", label: "Utbetalningar utan uträkning", value: failed }],
          now,
        },
        { roles: ["owner", "admin"] },
      );
    },
    undefined,
  );
}
