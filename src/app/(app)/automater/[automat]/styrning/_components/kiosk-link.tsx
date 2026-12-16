import { sql } from "drizzle-orm";

import { ButtonLink } from "@/components/v2/button";
import { getServiceDb } from "@/db/client";
import { safeErrorForLog } from "@/server/errors";

/**
 * "Styrning" på automatens sida, bara när automaten har Egen app: fack i Binderlab eller en
 * kopplad (inte spärrad) enhet. Ägare, admin och läsare (sidan visar rollens del).
 */
export async function KioskLink({
  orgId,
  machineId,
  code,
}: {
  orgId: string;
  machineId: string;
  code: string;
}) {
  let linked = false;
  try {
    const rows = await getServiceDb().execute(
      sql`select 1 where exists (
            select 1 from public.kiosk_slots s
            where s.organization_id = ${orgId}::uuid and s.machine_id = ${machineId}::uuid
              and s.archived_at is null)
          or exists (
            select 1 from public.kiosk_devices d
            where d.organization_id = ${orgId}::uuid and d.machine_id = ${machineId}::uuid
              and d.revoked_at is null)`,
    );
    linked = Array.from(rows).length > 0;
  } catch (error) {
    console.error("[styrning-länk]", safeErrorForLog(error));
  }
  if (!linked) return null;
  return (
    <ButtonLink href={`/automater/${encodeURIComponent(code.toLowerCase())}/styrning`} touch>
      Styrning
    </ButtonLink>
  );
}
