import "server-only";

import { sql } from "drizzle-orm";

import { clampClientError } from "@/lib/client-error";
import {
  isUuid,
  resolveActiveOrganization,
  withUserDbFor,
  type SessionUser,
} from "@/server/access";

/**
 * Sparar ett klientfel som den inloggade personen (RLS-rollen authenticated) via
 * public.report_client_error. Organisationen är personens aktiva organisation, avgjord på
 * servern som i appen (cookien `bl_org` om personen är medlem där, annars den första; utan
 * cookien sparades ingen organisation alls). Går uppslaget inte sparas felet ändå, utan
 * organisation: rapporten är viktigare än organisationen. Inget från klienten litas på: databasen
 * kontrollerar dessutom medlemskapet. Kastar aldrig: true = skickat till databasen (som tyst släpper
 * fler än 30 per person och timme), false = ogiltigt eller fel.
 */
export async function saveClientErrorFor(
  user: SessionUser,
  /** Cookien `bl_org` (önskad organisation), om den finns. */
  organizationId: string | null | undefined,
  input: unknown,
): Promise<boolean> {
  try {
    const report = clampClientError(input);
    if (!report) return false;
    const org = await activeOrganizationIdOrNull(user, organizationId);
    await withUserDbFor(user, (tx) =>
      tx.execute(
        sql`select public.report_client_error(
              ${report.path}, ${report.message}, ${report.stack}, ${report.digest},
              ${report.buildId}, ${report.userAgent}, ${JSON.stringify(report.extra)}::jsonb,
              ${org}::uuid
            )`,
      ),
    );
    return true;
  } catch (error) {
    console.error("[klientfel] Kunde inte spara felet:", error);
    return false;
  }
}

/** Den aktiva organisationens id, eller null om det inte finns någon eller uppslaget misslyckas. */
async function activeOrganizationIdOrNull(
  user: SessionUser,
  organizationId: string | null | undefined,
): Promise<string | null> {
  try {
    const active = await resolveActiveOrganization(
      user,
      isUuid(organizationId) ? organizationId : undefined,
    );
    return active?.id ?? null;
  } catch (error) {
    console.error("[klientfel] Kunde inte avgöra organisationen; sparar utan:", error);
    return null;
  }
}
