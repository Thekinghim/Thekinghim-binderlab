/**
 * Påhittad fixtur för assistenten v2 (docs/assistent-v2-plan.md, avsnitt 9). Inga riktiga
 * namn, butiker eller personer.
 *
 * - Fyra automater BL-T01…BL-T04 i fyra butiker, aktiva från 15 okt. 2026.
 * - Titlar: Kortpack A (med pris mot kund), B, C, Mystery pack (egen produkt) och Kortpack
 *   Lager (bara i vårt lager, i ingen automat).
 * - Två butiksavtal med vinstdelning (50 % från 1 okt., 40 % från 1 nov.), två med provision,
 *   ett partneravtal.
 * - Order varje dag 17 okt.–28 nov. kl. 10, 13 och 17 (lokal tid), färre i BL-T04. I dag
 *   (lördag 28 nov. 2026, nu kl. 14:30) bara order före 14:30.
 * - Tre 1 kr-rader "goods" i BL-T02 i går (inte markerade) och ett testköp som redan är
 *   markerat.
 * - Lagerhändelser: påfyllning 15 okt., i dag en påfyllning i BL-T03 av påfyllaren och en
 *   räkning i BL-T01 av ägaren; Awish-push lyckad (BL-T03) och misslyckad (BL-T01).
 * - En andra organisation (för isolering) och en demoorganisation.
 */

import { sql } from "drizzle-orm";

import * as s from "@/db/schema";
import type { Viewer } from "@/server/data/core/loaders";

import { viewerFor } from "./assistent-fixture";
import {
  asPostgres,
  asUser,
  createMember,
  createOrg,
  createUser,
  rows,
  uniqueSuffix,
  type TestUser,
} from "./helpers";

/** Nu i fixturen: lördag 28 nov. 2026 kl. 14:30 i Stockholm. */
export const V2_NOW = new Date("2026-11-28T13:30:00Z");
export const V2_TODAY = "2026-11-28";

export interface V2Fixture {
  readonly orgId: string;
  readonly owner: TestUser;
  readonly admin: TestUser;
  readonly viewer: TestUser;
  readonly refiller: TestUser;
  readonly machines: Record<"T01" | "T02" | "T03" | "T04", string>;
  readonly titles: Record<"A" | "B" | "C" | "Mystery" | "Lager", string>;
  readonly stores: Record<"Alfa" | "Beta" | "Gamma" | "Delta", string>;
  /** De tre 1 kr-raderna "goods" i går. */
  readonly goodsOrderIds: string[];
  readonly otherOrgId: string;
  readonly otherOwner: TestUser;
  readonly demoOrgId: string;
  readonly demoOwner: TestUser;
  viewerOf(user: TestUser, orgId?: string): Promise<Viewer>;
}

const PRICE: Record<string, number> = { A: 7900, B: 8900, C: 5900, Mystery: 9900 };

/** Lokal tid (Stockholm) → UTC-ögonblick. Sommartid till 25 okt. 2026. */
function local(date: string, hour: number, minute = 0): Date {
  const offset = date < "2026-10-25" ? 2 : 1;
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d, hour - offset, minute));
}

function eachDay(from: string, to: string): string[] {
  const out: string[] = [];
  for (
    let t = Date.parse(`${from}T00:00:00Z`);
    t <= Date.parse(`${to}T00:00:00Z`);
    t += 86_400_000
  ) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

export async function seedV2Fixture(): Promise<V2Fixture> {
  const owner = await createUser(`agare-v2-${uniqueSuffix()}@test.binderlab.se`);
  const orgId = await createOrg(owner, `Assistent v2 ${uniqueSuffix()}`);
  const [admin, viewer, refiller] = await Promise.all([
    createMember(orgId, "admin"),
    createMember(orgId, "viewer"),
    createMember(orgId, "refiller"),
  ]);
  const org = { organizationId: orgId };

  const ids = await asUser(owner, async (tx) => {
    const storeRows = await tx
      .insert(s.stores)
      .values([
        { ...org, name: "Butik Alfa", city: "Norrby" },
        { ...org, name: "Butik Beta", city: "Söderby" },
        { ...org, name: "Butik Gamma", city: "Västby" },
        { ...org, name: "Butik Delta", city: "Österby" },
      ])
      .returning();
    const [alfa, beta, gamma, delta] = storeRows as [
      (typeof storeRows)[0],
      (typeof storeRows)[0],
      (typeof storeRows)[0],
      (typeof storeRows)[0],
    ];
    await tx.insert(s.storeAgreements).values([
      {
        ...org,
        storeId: alfa.id,
        validFrom: "2026-10-01",
        commissionBp: 5000,
        commissionBase: "profit_after_costs",
      },
      {
        ...org,
        storeId: beta.id,
        validFrom: "2026-11-01",
        commissionBp: 4000,
        commissionBase: "profit_after_costs",
      },
      { ...org, storeId: gamma.id, validFrom: "2026-10-01", commissionBp: 1000 },
      { ...org, storeId: delta.id, validFrom: "2026-10-01", commissionBp: 1000 },
    ]);
    const machineRows = await tx
      .insert(s.machines)
      .values(
        ["T01", "T02", "T03", "T04"].map((c, i) => ({
          ...org,
          code: `BL-${c}`,
          name: `Testautomat ${i + 1}`,
          activeFrom: "2026-10-15",
        })),
      )
      .returning();
    const stores = [alfa, beta, gamma, delta];
    await tx.insert(s.machinePlacements).values(
      machineRows.map((m, i) => ({
        ...org,
        machineId: m.id,
        storeId: stores[i]!.id,
        validFrom: "2026-10-15",
      })),
    );
    const titleRows = await tx
      .insert(s.titles)
      .values([
        { ...org, name: "Kortpack A", series: "Serie 1" },
        { ...org, name: "Kortpack B", series: "Serie 1" },
        { ...org, name: "Kortpack C", series: "Serie 2" },
        { ...org, name: "Mystery pack", ownProduct: true },
        { ...org, name: "Kortpack Lager", series: "Serie 2" },
      ])
      .returning();
    const t = Object.fromEntries(
      ["A", "B", "C", "Mystery", "Lager"].map((k, i) => [k, titleRows[i]!.id]),
    ) as V2Fixture["titles"];
    await tx.insert(s.purchasePrices).values([
      { ...org, titleId: t.A, unitCostOre: 4000, customerPriceOre: 4500, validFrom: "2026-10-01" },
      { ...org, titleId: t.B, unitCostOre: 5000, validFrom: "2026-10-01" },
      { ...org, titleId: t.C, unitCostOre: 3000, validFrom: "2026-10-01" },
      { ...org, titleId: t.Mystery, unitCostOre: 6000, validFrom: "2026-10-01" },
      { ...org, titleId: t.Lager, unitCostOre: 4500, validFrom: "2026-10-01" },
    ]);
    await tx.execute(sql`
      insert into public.partner_agreements (organization_id, partner_name, profit_share_bp, reimburse_cost, valid_from)
      values (${orgId}::uuid, 'Partner Test', 5000, true, '2026-10-01')`);
    const [source] = await tx
      .insert(s.dataSources)
      .values({ ...org, provider: "awish_csv", name: "Awish CSV" })
      .returning();
    await tx.insert(s.sourceMachines).values(
      machineRows.map((m, i) => ({
        ...org,
        dataSourceId: source!.id,
        externalId: `AW-T${i + 1}`,
        externalName: `Enhet ${i + 1}`,
        externalDeviceNo: `9000${i + 1}`,
        machineId: m.id,
      })),
    );

    // Innehållet i automaterna: A, B, C i alla, Mystery bara i BL-T01.
    const content: Array<[number, string]> = [];
    machineRows.forEach((_, i) => {
      content.push([i, t.A], [i, t.B], [i, t.C]);
      if (i === 0) content.push([i, t.Mystery]);
    });
    await tx.insert(s.machineSlots).values(
      content.map(([i, titleId]) => ({
        ...org,
        machineId: machineRows[i]!.id,
        titleId,
        slots: 2,
        validFrom: "2026-10-15",
      })),
    );

    // Lagerplatser: automaternas skapas av databasen; vårt lager läggs till här.
    const [home] = await tx
      .insert(s.stockLocations)
      .values({ ...org, kind: "warehouse", name: "Lager Hem" })
      .returning();
    const locations = await rows<{ id: string; machine_id: string | null }>(
      tx,
      sql`select id::text as id, machine_id::text as machine_id from public.stock_locations
          where organization_id = ${orgId}::uuid and kind = 'machine'`,
    );
    const locationOf = (machineId: string) => locations.find((l) => l.machine_id === machineId)!.id;
    await tx.insert(s.stockEvents).values([
      ...content.map(([i, titleId]) => ({
        ...org,
        locationId: locationOf(machineRows[i]!.id),
        titleId,
        kind: "refill" as const,
        quantity: 60,
        occurredAt: local("2026-10-15", 8),
        performedBy: owner.id,
      })),
      {
        ...org,
        locationId: home!.id,
        titleId: t.Lager,
        kind: "receipt" as const,
        quantity: 30,
        occurredAt: local("2026-10-10", 8),
      },
      {
        ...org,
        locationId: home!.id,
        titleId: t.A,
        kind: "receipt" as const,
        quantity: 10,
        occurredAt: local("2026-10-10", 8),
      },
    ]);

    // Order: varje dag kl. 10, 13 och 17; BL-T04 bara kl. 13. I dag bara före 14:30.
    const orders: Array<typeof s.orders.$inferInsert> = [];
    let n = 0;
    const days = eachDay("2026-10-17", V2_TODAY);
    days.forEach((day, d) => {
      machineRows.forEach((m, i) => {
        const hours = i === 3 ? [13] : [10, 13, 17];
        for (const h of hours) {
          if (day === V2_TODAY && h >= 14) continue;
          const titleKey =
            i === 0 && h === 17 ? "Mystery" : (["A", "B", "C"] as const)[(d + i + h) % 3]!;
          n += 1;
          orders.push({
            ...org,
            dataSourceId: source!.id,
            externalId: `V2-${n}`,
            rawTitle: titleKey === "Mystery" ? "Mystery pack" : `Kortpack ${titleKey}`,
            titleId: t[titleKey],
            orderedAt: local(day, h, (i * 7) % 50),
            amountOre: PRICE[titleKey]!,
            paymentMethod: "card",
            machineId: m.id,
            sourceHash: `v2-${orgId}-${n}`,
          });
        }
      });
    });
    // Tre gratispack (1 kr, "goods") i BL-T02 i går, och ett testköp i BL-T01.
    for (let k = 0; k < 3; k++) {
      n += 1;
      orders.push({
        ...org,
        dataSourceId: source!.id,
        externalId: `V2-goods-${k}`,
        rawTitle: "goods",
        titleId: null,
        orderedAt: local("2026-11-27", 11, k * 5),
        amountOre: 100,
        paymentMethod: "card",
        machineId: machineRows[1]!.id,
        sourceHash: `v2-${orgId}-goods-${k}`,
      });
    }
    orders.push({
      ...org,
      dataSourceId: source!.id,
      externalId: "V2-test",
      rawTitle: "Kortpack A",
      titleId: t.A,
      orderedAt: local("2026-11-26", 12),
      amountOre: 7900,
      paymentMethod: "card",
      machineId: machineRows[0]!.id,
      sourceHash: `v2-${orgId}-test`,
    });
    const inserted = await tx.insert(s.orders).values(orders).returning({
      id: s.orders.id,
      externalId: s.orders.externalId,
    });

    // I dag: påfyllning i BL-T03 (påfyllaren) och räkning i BL-T01 (ägaren).
    await tx.insert(s.stockEvents).values([
      {
        ...org,
        locationId: locationOf(machineRows[2]!.id),
        titleId: t.A,
        kind: "refill",
        quantity: 5,
        occurredAt: local(V2_TODAY, 9),
        performedBy: refiller.id,
        note: "Påfyllning i dag",
      },
      {
        ...org,
        locationId: locationOf(machineRows[0]!.id),
        titleId: t.B,
        kind: "count",
        quantity: 12,
        occurredAt: local(V2_TODAY, 9, 30),
        performedBy: owner.id,
      },
    ]);
    return {
      machines: Object.fromEntries(
        ["T01", "T02", "T03", "T04"].map((c, i) => [c, machineRows[i]!.id]),
      ) as V2Fixture["machines"],
      titles: t,
      stores: { Alfa: alfa.id, Beta: beta.id, Gamma: gamma.id, Delta: delta.id },
      goodsOrderIds: inserted.filter((o) => o.externalId.startsWith("V2-goods")).map((o) => o.id),
      testOrderId: inserted.find((o) => o.externalId === "V2-test")!.id,
    };
  });

  // Systemets rader: testköpsmarkering, Awish-push.
  await asPostgres(async (tx) => {
    await tx.execute(
      sql`update public.orders set test_purchase_at = ${local("2026-11-26", 13).toISOString()}::timestamptz where id = ${ids.testOrderId}::uuid`,
    );
    await tx.execute(sql`
      insert into public.automation_log (organization_id, kind, machine_id, units, occurred_at) values
        (${orgId}::uuid, 'awish_push', ${ids.machines.T03}::uuid, 5, ${local(V2_TODAY, 9, 2).toISOString()}::timestamptz),
        (${orgId}::uuid, 'awish_push_failed', ${ids.machines.T01}::uuid, 12, ${local(V2_TODAY, 9, 33).toISOString()}::timestamptz)`);
  });

  // En andra organisation med egen data (isolering) och en demo.
  const otherOwner = await createUser(`agare-v2-annan-${uniqueSuffix()}@test.binderlab.se`);
  const otherOrgId = await createOrg(otherOwner, `Annan ${uniqueSuffix()}`);
  await asUser(otherOwner, async (tx) => {
    const o = { organizationId: otherOrgId };
    const [m] = await tx
      .insert(s.machines)
      .values({ ...o, code: "BL-X01", name: "Annans automat", activeFrom: "2026-10-01" })
      .returning();
    const [title] = await tx
      .insert(s.titles)
      .values({ ...o, name: "Annans pack" })
      .returning();
    const [src] = await tx
      .insert(s.dataSources)
      .values({ ...o, provider: "awish_csv", name: "Awish CSV" })
      .returning();
    await tx.insert(s.orders).values({
      ...o,
      dataSourceId: src!.id,
      externalId: "X-1",
      rawTitle: "Annans pack",
      titleId: title!.id,
      orderedAt: local("2026-11-27", 12),
      amountOre: 12_300,
      paymentMethod: "card",
      machineId: m!.id,
      sourceHash: `x-${otherOrgId}`,
    });
  });
  const demoOwner = await createUser(`agare-v2-demo-${uniqueSuffix()}@test.binderlab.se`);
  const demoOrgId = await createOrg(demoOwner, `Demo ${uniqueSuffix()}`);
  await asPostgres((tx) =>
    tx.execute(sql`update public.organizations set is_demo = true where id = ${demoOrgId}::uuid`),
  );

  return {
    orgId,
    owner,
    admin,
    viewer,
    refiller,
    machines: ids.machines,
    titles: ids.titles,
    stores: ids.stores,
    goodsOrderIds: ids.goodsOrderIds,
    otherOrgId,
    otherOwner,
    demoOrgId,
    demoOwner,
    viewerOf: (user, id = orgId) => viewerFor(user, id),
  };
}
