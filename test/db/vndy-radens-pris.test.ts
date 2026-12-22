/**
 * Engångsrättningen 20270120000000_vndy_radens_pris.sql: sparade köp från Vndy där flera av en
 * vara tog pengar från en annan vara. Påhittade varor och belopp; allt rullas tillbaka.
 */
import { readFileSync } from "node:fs";

import { sql } from "drizzle-orm";
import { expect, it } from "vitest";

import type { Tx } from "@/db/client";

import { attempt, one, rollback, rows, seedTenantFixture } from "./helpers";

const MIGRATION = readFileSync("supabase/migrations/20270120000000_vndy_radens_pris.sql", "utf8");

it("rättar beloppen per vara, aldrig köpets summa, och rör inte stängda månader", async () => {
  const f = await seedTenantFixture();
  await rollback(async (tx: Tx) => {
    await tx.execute(sql`reset role`);
    const { id: source } = await one<{ id: string }>(
      tx,
      sql`insert into public.data_sources (organization_id, provider, name)
          values (${f.orgId}::uuid, 'vndy', 'Vndy') returning id`,
    );
    const { id: sm } = await one<{ id: string }>(
      tx,
      sql`insert into public.source_machines (organization_id, data_source_id, external_id,
            external_name, external_device_no, machine_id)
          values (${f.orgId}::uuid, ${source}::uuid, 'vm_rad', 'Vndy', '1', ${f.machineId}::uuid)
          returning id`,
    );
    const buy = async (
      tradeNo: string,
      at: string,
      total: number,
      lines: [row: number | null, qty: number][],
      packs: number[],
    ) => {
      const items = lines.map(([finalPriceOre, quantity], i) => ({
        slotNo: i + 1,
        finalPriceOre,
        quantity,
      }));
      await tx.execute(
        sql`insert into public.vndy_transactions (organization_id, data_source_id, trade_no,
              source_machine_id, vndy_status, created_at_source, total_ore, items, outcome, orders)
            values (${f.orgId}::uuid, ${source}::uuid, ${tradeNo}, ${sm}::uuid, 'DISPENSED',
              ${at}::timestamptz, ${total}, ${JSON.stringify(items)}::jsonb, 'imported',
              ${packs.length})`,
      );
      const ids = lines.flatMap(([, q], i) =>
        Array.from({ length: q }, (_, k) => `${tradeNo}:${i + 1}:${k + 1}`),
      );
      for (const [i, id] of ids.entries()) {
        await tx.execute(
          sql`insert into public.orders (organization_id, data_source_id, external_id, raw_title,
                ordered_at, amount_ore, source_machine_id, machine_id, import_id, source_hash)
              values (${f.orgId}::uuid, ${source}::uuid, ${id}, 'Vara', ${at}::timestamptz,
                ${packs[i]!}, ${sm}::uuid, ${f.machineId}::uuid, ${f.importId}::uuid, md5(${id}))`,
        );
      }
    };
    const amounts = async (tradeNo: string) =>
      (
        await rows<{ ore: string }>(
          tx,
          sql`select amount_ore::text as ore from public.orders
              where data_source_id = ${source}::uuid and external_id like ${`${tradeNo}:%`}
              order by external_id`,
        )
      ).map((r) => Number(r.ore));

    const day = "2026-05-12T10:00:00Z";
    // 3 × 100 kr och 1 × 1 000 kr: raderna lästes som pris per pack (300, 300, 300, 1 000).
    await buy("fel", day, 130000, [[30000, 3], [100000, 1]], [20526, 20526, 20527, 68421]); // prettier-ignore
    // Udda ören: resten på det första packet.
    await buy("udda", day, 1101, [[101, 2], [1000, 1]], [92, 92, 917]); // prettier-ignore
    await buy("ratt", day, 30000, [[20000, 2], [10000, 1]], [10000, 10000, 10000]); // prettier-ignore
    // Raderna summerar inte till köpet, eller saknar pris: rörs inte.
    await buy("rabatt", day, 25000, [[20000, 2], [10000, 1]], [10000, 10000, 5000]); // prettier-ignore
    await buy("okand", day, 30000, [[null, 2], [10000, 1]], [12000, 12000, 6000]); // prettier-ignore
    await buy("stangd", "2026-04-12T10:00:00Z", 130000, [[30000, 3], [100000, 1]], [20526, 20526, 20527, 68421]); // prettier-ignore
    await tx.execute(
      sql`insert into public.period_closes (organization_id, month)
          values (${f.orgId}::uuid, '2026-04-01')`,
    );

    await tx.execute(sql.raw(MIGRATION));

    expect(await amounts("fel")).toEqual([10000, 10000, 10000, 100000]);
    expect(await amounts("udda")).toEqual([51, 50, 1000]);
    expect(await amounts("ratt")).toEqual([10000, 10000, 10000]);
    expect(await amounts("rabatt")).toEqual([10000, 10000, 5000]);
    expect(await amounts("okand")).toEqual([12000, 12000, 6000]);
    expect(await amounts("stangd")).toEqual([20526, 20526, 20527, 68421]);

    // Låset är på igen.
    const again = await attempt(tx, (sp) =>
      sp.execute(
        sql`update public.orders set amount_ore = 1 where data_source_id = ${source}::uuid`,
      ),
    );
    expect(again).toMatchObject({ ok: false, code: "BL007" });
  });
});
