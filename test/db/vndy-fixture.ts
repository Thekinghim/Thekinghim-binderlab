/**
 * Vndy (20270105005100_vndy.sql): en datakälla, en automat hos Vndy kopplad till fixturens
 * automat, en vara, ett köp, ett fack, en rad i fackets historik, en prisändring, en sändning och en dag ur
 * försäljningsrapporten, så att varje Vndy-tabell har en rad per
 * organisation i isoleringstesterna. Bara i de testerna, inte i den delade fixturen.
 */
import { sql } from "drizzle-orm";

import { asPostgres, one, type TenantFixture } from "./helpers";

export async function seedVndy(f: TenantFixture): Promise<void> {
  await asPostgres(async (tx) => {
    const { id: source } = await one<{ id: string }>(
      tx,
      sql`insert into public.data_sources (organization_id, provider, name)
          values (${f.orgId}::uuid, 'vndy', 'Vndy') returning id`,
    );
    const { id: sm } = await one<{ id: string }>(
      tx,
      sql`insert into public.source_machines (organization_id, data_source_id, external_id,
            external_name, external_device_no, machine_id)
          values (${f.orgId}::uuid, ${source}::uuid, 'vm_fixtur', 'Vndy 1001', '1001',
            ${f.machineId}::uuid)
          returning id`,
    );
    await tx.execute(
      sql`insert into public.vndy_products (organization_id, data_source_id, product_id, name,
            price_ore, title_id, match)
          values (${f.orgId}::uuid, ${source}::uuid, 'prod_fixtur', 'Fixturvara', 8900,
            ${f.titleId}::uuid, 'auto')`,
    );
    const { id: trade } = await one<{ id: string }>(
      tx,
      sql`insert into public.vndy_transactions (organization_id, data_source_id, trade_no,
            source_machine_id, vndy_status, created_at_source, completed_at, total_ore, outcome,
            orders, import_id)
          values (${f.orgId}::uuid, ${source}::uuid, 'quote_fixtur', ${sm}::uuid, 'DISPENSED',
            '2025-03-12T10:00:00Z', '2025-03-12T10:00:20Z', 8900, 'imported', 1,
            ${f.importId}::uuid)
          returning id`,
    );
    await tx.execute(
      sql`insert into public.vndy_order_products (organization_id, data_source_id, order_id,
            transaction_id, product_id, slot_no)
          values (${f.orgId}::uuid, ${source}::uuid, ${f.orderIds[0]!}::uuid, ${trade}::uuid,
            'prod_fixtur', 1)`,
    );
    await tx.execute(
      sql`insert into public.vndy_lanes (organization_id, data_source_id, source_machine_id,
            slot_no, product_id, name, quantity, price_ore, read_at)
          values (${f.orgId}::uuid, ${source}::uuid, ${sm}::uuid, 1, 'prod_fixtur', 'Fixturvara',
            4, 8900, '2025-03-12T10:05:00Z')`,
    );
    await tx.execute(
      sql`insert into public.vndy_lane_events (organization_id, data_source_id, source_machine_id,
            slot_no, kind, source, old_price_ore, new_price_ore, read_at)
          values (${f.orgId}::uuid, ${source}::uuid, ${sm}::uuid, 1, 'pris', 'utanfor', 8900, 7900,
            '2025-03-12T10:05:00Z')`,
    );
    await tx.execute(
      sql`insert into public.vndy_price_acks (organization_id, machine_id, slot_no, product_id,
            price_ore)
          values (${f.orgId}::uuid, ${f.machineId}::uuid, 1, 'prod_fixtur', 8900)`,
    );
    await tx.execute(
      sql`insert into public.vndy_price_changes (organization_id, data_source_id, machine_id,
            product_id, product_name, price_ore, route, lanes, status)
          values (${f.orgId}::uuid, ${source}::uuid, ${f.machineId}::uuid, 'prod_fixtur',
            'Fixturvara', 9900, 'slot',
            '[{"slotNo":1,"from":8900,"to":9900,"ok":true,"after":9900}]'::jsonb, 'ok')`,
    );
    await tx.execute(
      sql`insert into public.vndy_daily_totals (organization_id, data_source_id,
            source_machine_id, day, sales, delivered_ore, owed_ore, voided_ore)
          values (${f.orgId}::uuid, ${source}::uuid, ${sm}::uuid, '2025-03-12', 1, 8900, 0, 0)`,
    );
    await tx.execute(
      sql`insert into public.vndy_pushes (organization_id, data_source_id, machine_id, status,
            lanes, slots_updated)
          values (${f.orgId}::uuid, ${source}::uuid, ${f.machineId}::uuid, 'ok',
            '[{"slotNo":1,"from":4,"to":6,"ok":true}]'::jsonb, 1)`,
    );
    // Kamerans smarta funktioner (20270124000000_kamera_smart.sql).
    await tx.execute(
      sql`insert into public.camera_smart (organization_id, machine_id)
          values (${f.orgId}::uuid, ${f.machineId}::uuid)`,
    );
    await tx.execute(
      sql`insert into public.camera_events (organization_id, machine_id, kind, at)
          values (${f.orgId}::uuid, ${f.machineId}::uuid, 'person', '2025-03-12T02:00:00Z')`,
    );
  });
}
