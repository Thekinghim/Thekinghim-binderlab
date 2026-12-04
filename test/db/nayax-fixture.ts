/**
 * Nayax (20270105000100_nayax.sql): en datakälla, en automat hos Nayax och ett köp som matchats
 * mot fixturens första order, så att nayax_transactions har en rad per organisation i
 * isoleringstesterna. Bara i de testerna, inte i den delade fixturen.
 */
import { sql } from "drizzle-orm";

import { asPostgres, one, type TenantFixture } from "./helpers";

export async function seedNayax(f: TenantFixture): Promise<void> {
  await asPostgres(async (tx) => {
    const { id: source } = await one<{ id: string }>(
      tx,
      sql`insert into public.data_sources (organization_id, provider, name)
          values (${f.orgId}::uuid, 'nayax', 'Nayax') returning id`,
    );
    const { id: sm } = await one<{ id: string }>(
      tx,
      sql`insert into public.source_machines (organization_id, data_source_id, external_id,
            external_name, machine_id)
          values (${f.orgId}::uuid, ${source}::uuid, '942001', 'BL-001', ${f.machineId}::uuid)
          returning id`,
    );
    await tx.execute(
      sql`insert into public.nayax_transactions (organization_id, data_source_id, transaction_id,
            source_machine_id, machine_id, paid_at, amount_ore, status, order_id, title_source,
            import_id)
          values (${f.orgId}::uuid, ${source}::uuid, '880001', ${sm}::uuid, ${f.machineId}::uuid,
            '2025-03-12T10:00:30Z', 8900, 'matched_awish', ${f.orderIds[0]!}::uuid, 'awish',
            ${f.importId}::uuid)`,
    );
  });
}
