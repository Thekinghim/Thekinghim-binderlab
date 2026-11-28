/**
 * butik_resultat ska ge samma tal som appens egen butikssida (Butiker → butiken): intäkt med
 * alla order (även de utan inköpspris), vinst före och efter butikens andel som Lönsamhet,
 * och "till butiken" som avräkningen (provision på alla order + hyra).
 */

import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";

import * as s from "@/db/schema";
import { profitability, storeCompensation } from "@/domain";
import { toolContextFor } from "@/server/assistant/service";
import { storeResultTool } from "@/server/assistant/tools/helpers";
import { loadDomainInputFor } from "@/server/data/core/loaders";

import { asUser, rows } from "./helpers";
import { seedV2Fixture, V2_NOW, type V2Fixture } from "./assistent-v2-fixture";

let fx: V2Fixture;

beforeAll(async () => {
  fx = await seedV2Fixture();
  // En titel utan inköpspris och två order på den i Butik Alfas automat (BL-T01).
  await asUser(fx.owner, async (tx) => {
    const o = { organizationId: fx.orgId };
    const [title] = await tx
      .insert(s.titles)
      .values({ ...o, name: "Kortpack utan pris" })
      .returning();
    const [src] = await rows<{ id: string }>(
      tx,
      sql`select id::text as id from public.data_sources where organization_id = ${fx.orgId}::uuid limit 1`,
    );
    await tx.insert(s.orders).values(
      [1, 2].map((n) => ({
        ...o,
        dataSourceId: src!.id,
        externalId: `OPRIS-${n}`,
        rawTitle: "Kortpack utan pris",
        titleId: title!.id,
        orderedAt: new Date(`2026-11-2${n}T11:00:00Z`),
        amountOre: 15_000,
        paymentMethod: "card",
        machineId: fx.machines.T01 ?? Object.values(fx.machines)[0]!,
        sourceHash: `opris-${n}-${fx.orgId}`,
      })),
    );
  });
});

describe("butik_resultat mot butikssidan", () => {
  it("samma intäkt, vinst och belopp till butiken som appen", async () => {
    const viewer = await fx.viewerOf(fx.owner);
    const ctx = { ...toolContextFor(viewer, "owner", V2_NOW), demo: false };
    const period = { start: "2026-11-14", end: "2026-11-28" } as const;
    const out = await storeResultTool.run(ctx, {
      butik: "Butik Alfa",
      fran: period.start,
      till: period.end,
    });
    const d = (out.data as { period: Record<string, unknown> }).period;

    // Som butikssidan (loadStoreDetail): loadDomainInput med butiken vald.
    const input = await loadDomainInputFor(
      viewer,
      { period, compare: null, storeId: fx.stores.Alfa },
      V2_NOW,
    );
    const row = profitability(input.current, "store").rows.find(
      (r) => r.kind === "item" && r.key === fx.stores.Alfa,
    )!;
    const toStore = storeCompensation(input.current).stores.find(
      (c) => c.storeId === fx.stores.Alfa,
    )!.totalOre;
    expect(row.unpricedOrders).toBe(2);

    expect(d.intaktOre).toBe(row.revenueOre + row.unpricedRevenueOre);
    expect(d.vinstForeButikensAndelOre).toBe(row.profitBeforeShareOre);
    expect(d.varDelOre).toBe(row.profitOre);
    expect(d.butikensAndelOre).toBe(row.compensationOre);
    expect(d.tillButikenOre).toBe(toStore);
    expect(d.orderUtanInkopspris).toBe(2);
  });
});
