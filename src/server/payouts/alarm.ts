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
 * Föll hela omräkningen (t.ex. en krock med en ändring som pågick samtidigt) larmar bara
 * nattens jobb direkt. Från sidan och Ekonomi sparas första gången tyst som ett info-larm
 * (ingen avisering), och först en andra omräkning i rad som faller gör det till en varning
 * som aviseras. En omräkning utan fel stänger det, så räkningen börjar om. Fel för enskilda
 * utbetalningar larmar direkt som förut.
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
import {
  raiseSystemAlert,
  resolveSystemAlert,
  type SystemAlertInput,
} from "@/server/monitoring/system-alerts";

export function allocationAlarmKey(orgId: string): string {
  return `payout_allocation:${orgId}`;
}

/** Titeln på larmet (antal utbetalningar, inga belopp). */
export function allocationAlarmTitle(count: number): string {
  return count === 1
    ? "En utbetalning från Nayax kunde inte räknas"
    : `${count} utbetalningar från Nayax kunde inte räknas`;
}

/** Titeln när hela omräkningen föll (ingen utbetalning angiven). */
export const WHOLE_FAILED_TITLE = "Utbetalningarna från Nayax kunde inte räknas om";

/** Titeln första gången hela omräkningen föll från sidan (inget aviseras än). */
export const WHOLE_FAILED_ONCE_TITLE = "Utbetalningarna från Nayax kunde inte räknas om en gång";

/** Utfallet av en omräkning, som larmet behöver det. */
export interface AllocationOutcome {
  /** Antalet fel (utbetalningar utan uträkning; hela omräkningen som föll räknas som ett). */
  readonly failed: number;
  /** Hela omräkningen föll (felet utan utbetalning). */
  readonly wholeFailed: boolean;
  /** Var omräkningen kördes: nattens jobb, eller sidan och Ekonomi. */
  readonly source: "job" | "page";
}

/**
 * Öppnar, räknar upp eller stänger larmet efter en omräkning (se filens början för när det
 * aviseras). Kör som systemet (larm skrivs aldrig av användaren, se system-alerts.ts); `db`
 * hämtas inne i safely() så att inte heller det kan stoppa sidan eller jobbet.
 */
export async function syncAllocationAlarm(
  orgId: string,
  outcome: AllocationOutcome,
  now: Date,
  db?: Db,
): Promise<void> {
  await safely(
    "larm för utbetalningarnas uträkning",
    async () => {
      const conn = db ?? getServiceDb();
      const key = allocationAlarmKey(orgId);
      if (outcome.failed === 0) {
        await resolveSystemAlert(conn, orgId, key, now);
        return;
      }
      const [org] = Array.from(
        await conn.execute(sql`select is_demo from public.organizations where id = ${orgId}::uuid`),
      ) as { is_demo: boolean }[];
      if (!org || org.is_demo) return;
      const base = {
        organizationId: orgId,
        kind: "job_failed",
        key,
        detail:
          "Utbetalningen saknar uträkning, så ingen ser vad butikerna, partnern och momsen ska ha från den. Öppna Utbetalningar för att se varför och rätta det.",
        rule: "Larm när en utbetalning från Nayax inte går att räkna. Föll hela omräkningen larmar det från nattens jobb, eller när den föll två gånger i rad. Stängs när alla utbetalningar har räknats.",
        link: "/pengar/utbetalningar",
        figures: [{ key: "failed", label: "Utbetalningar utan uträkning", value: outcome.failed }],
        now,
      } satisfies Omit<SystemAlertInput, "severity" | "title">;
      if (!outcome.wholeFailed) {
        await raiseAndNotify(
          conn,
          { ...base, severity: "warning", title: allocationAlarmTitle(outcome.failed) },
          { roles: ["owner", "admin"] },
        );
        return;
      }
      if (outcome.source === "page") {
        const [open] = Array.from(
          await conn.execute(sql`
            select severity::text as severity from public.alerts
            where organization_id = ${orgId}::uuid and incident_key = ${key}
              and alert_group = 'system' and status = 'open'`),
        ) as { severity: string }[];
        if (!open) {
          // Första gången: tyst (en krock med en samtidig ändring går oftast över av sig själv).
          await raiseSystemAlert(conn, {
            ...base,
            severity: "info",
            title: WHOLE_FAILED_ONCE_TITLE,
            detail:
              "Omräkningen av utbetalningarna föll en gång. Faller den igen innan den har gått igenom kommer ett larm.",
          });
          return;
        }
        // Andra gången i rad (info → varning aviseras som högre allvar), eller ett larm som
        // redan är öppet för en utbetalning: det räknas upp utan ny avisering.
      }
      await raiseAndNotify(
        conn,
        { ...base, severity: "warning", title: WHOLE_FAILED_TITLE },
        { roles: ["owner", "admin"] },
      );
    },
    undefined,
  );
}
