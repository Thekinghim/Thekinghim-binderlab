/**
 * "Pengar på väg in" (Pengar → Utbetalningar), mot testdatabasen: det Nayax och Loomis har
 * betalat och ungefär ska betala än, räknat från den sista betalda dagen.
 */

import { sql } from "drizzle-orm";
import { beforeAll, expect, it } from "vitest";

import * as s from "@/db/schema";
import { AuthorizationError, listOrganizationsFor } from "@/server/access";
import { addLoomisPayoutFor } from "@/server/accounting/card-providers";
import { addManualPayoutFor } from "@/server/accounting/service";
import type { Viewer } from "@/server/data/core/loaders";
import { loadIncomingFor } from "@/server/payouts/incoming";
import { expectedForPeriodFor } from "@/server/payouts/service";

import {
  asUser,
  createMember,
  createOrg,
  createUser,
  db,
  uniqueSuffix,
  type TestUser,
} from "./helpers";

const NOW = new Date("2025-04-20T10:00:00Z");
const TODAY = "2025-04-20";

let orgId: string;
let ownerUser: TestUser;
let owner: Viewer;
let reader: Viewer;
let refiller: Viewer;
let nayaxMachine: string;
let loomisMachine: string;
let loomisSource: { id: string; dataSourceId: string };

async function viewerFor(u: TestUser): Promise<Viewer> {
  const user = { userId: u.id, email: u.email };
  const organization = (await listOrganizationsFor(user)).find((o) => o.id === orgId);
  if (!organization) throw new Error("Saknar medlemskap");
  return { user, organization };
}

const incoming = async () => {
  const view = await loadIncomingFor(owner, NOW);
  return {
    nayax: view.providers.find((p) => p.provider === "nayax")!,
    loomis: view.providers.find((p) => p.provider === "loomis")!,
    total: view.totalOre,
  };
};

beforeAll(async () => {
  ownerUser = await createUser(`vag-agare-${uniqueSuffix()}@test.binderlab.se`);
  orgId = await createOrg(ownerUser, `Pengar på väg ${uniqueSuffix()}`);
  owner = await viewerFor(ownerUser);
  reader = await viewerFor(await createMember(orgId, "viewer"));
  refiller = await viewerFor(await createMember(orgId, "refiller"));
  await asUser(ownerUser, async (tx) => {
    const org = { organizationId: orgId };
    const machines = await tx
      .insert(s.machines)
      .values([
        { ...org, code: "BL-001", name: "Automat 1", activeFrom: "2025-01-01" },
        {
          ...org,
          code: "BL-002",
          name: "Automat 2",
          activeFrom: "2025-01-01",
          paymentProvider: "loomis",
        },
      ])
      .returning();
    nayaxMachine = machines.find((m) => m.code === "BL-001")!.id;
    loomisMachine = machines.find((m) => m.code === "BL-002")!.id;
    const [title] = await tx
      .insert(s.titles)
      .values({ ...org, name: "Pokémon 151" })
      .returning();
    await tx
      .insert(s.purchasePrices)
      .values({ ...org, titleId: title!.id, unitCostOre: 2000, validFrom: "2025-01-01" });
    const [source] = await tx
      .insert(s.dataSources)
      .values({ ...org, provider: "awish_csv", name: "Awish CSV" })
      .returning();
    const sourceMachines = await tx
      .insert(s.sourceMachines)
      .values([
        {
          ...org,
          dataSourceId: source!.id,
          externalId: "AW-1",
          externalName: "Order Machine 1",
          machineId: nayaxMachine,
        },
        {
          ...org,
          dataSourceId: source!.id,
          externalId: "AW-2",
          externalName: "Order Machine 2",
          machineId: loomisMachine,
        },
      ])
      .returning();
    loomisSource = sourceMachines.find((m) => m.machineId === loomisMachine)!;
    const [imp] = await tx
      .insert(s.imports)
      .values({
        ...org,
        dataSourceId: source!.id,
        trigger: "upload",
        fileName: "orders.csv",
        fileSha256: "d".repeat(64),
        storagePath: `${orgId}/imports/orders.csv`,
        parserVersion: "awish-csv@1",
        status: "succeeded",
      })
      .returning();
    const base = {
      ...org,
      dataSourceId: source!.id,
      rawTitle: "Pokemon 151",
      titleId: title!.id,
      amountOre: 4900,
      importId: imp!.id,
    };
    const order = (machineId: string, n: number, i: number) => ({
      ...base,
      machineId,
      sourceMachineId: sourceMachines.find((m) => m.machineId === machineId)!.id,
      externalId: String(n),
      orderedAt: new Date(`2025-04-${String(i + 1).padStart(2, "0")}T10:00:00Z`),
      sourceHash: `kort-${n}`,
    });
    // Automat 1: tio order à 49 kr 1–10 april. Automat 2: fyra order 1–4 april.
    await tx
      .insert(s.orders)
      .values([
        ...Array.from({ length: 10 }, (_, i) => order(nayaxMachine, 80001 + i, i)),
        ...Array.from({ length: 4 }, (_, i) => order(loomisMachine, 81001 + i, i)),
      ]);
  });
});

it("utan inskrivna utbetalningar visas bara det sålda, inte något på väg", async () => {
  const v = await incoming();
  expect(v.nayax).toMatchObject({
    last: null,
    from: "2025-04-01",
    soldOre: 49_000,
    expectedOre: null,
  });
  expect(v.loomis).toMatchObject({
    last: null,
    from: "2025-04-01",
    soldOre: 19_600,
    expectedOre: null,
  });
  expect(v.total).toBeNull();
  // Formuläret kan gissa dagar även för köp före den här månaden.
  expect(v.loomis.daysFrom).toBe("2025-01-18");
});

it("räknar från dagen efter den senast betalda, per kortsystem", async () => {
  await addManualPayoutFor(
    owner,
    { period: { start: "2025-04-01", end: "2025-04-06" }, amountOre: 28_000, paidOn: "2025-04-08" },
    TODAY,
  );
  await addLoomisPayoutFor(
    owner,
    { period: { start: "2025-04-01", end: "2025-04-02" }, amountOre: 9_500, paidOn: "2025-04-03" },
    TODAY,
  );
  const v = await incoming();
  // Nayax: fyra order 7–10 april, minus avgiften som väntat för samma dagar.
  const same = await expectedForPeriodFor(owner, { start: "2025-04-07", end: TODAY });
  expect(v.nayax).toMatchObject({
    last: { amountOre: 28_000, date: "2025-04-08", coveredTo: "2025-04-06" },
    receivedMonthOre: 28_000,
    from: "2025-04-07",
    soldOre: 19_600,
    expectedOre: same.netOre,
  });
  // Loomis: två order 3–4 april à 49 kr, minus 3 %.
  expect(v.loomis).toMatchObject({
    last: { amountOre: 9_500, date: "2025-04-03", coveredTo: "2025-04-02" },
    receivedMonthOre: 9_500,
    from: "2025-04-03",
    soldOre: 9_800,
    expectedOre: 9_506,
  });
  expect(v.total).toBe(same.netOre + 9_506);
});

it("dagssumman från automaten går före orderna: levererat + skuld, inte tillbakadraget", async () => {
  await db().execute(
    sql`insert into public.vndy_daily_totals (organization_id, data_source_id, source_machine_id,
          day, sales, delivered_ore, owed_ore, voided_ore)
        values (${orgId}::uuid, ${loomisSource.dataSourceId}::uuid, ${loomisSource.id}::uuid,
          '2025-04-03', 3, 10000, 2000, 7000)`,
  );
  const v = await incoming();
  // 3 april ur dagssumman (120 kr), 4 april ur ordern (49 kr).
  expect(v.loomis).toMatchObject({ soldOre: 16_900 });
});

it("en dagssumma som lästes samma dag kan ligga efter: då gäller orderna om de är fler", async () => {
  await db().execute(
    sql`insert into public.vndy_daily_totals (organization_id, data_source_id, source_machine_id,
          day, sales, delivered_ore, owed_ore, voided_ore, synced_at)
        values (${orgId}::uuid, ${loomisSource.dataSourceId}::uuid, ${loomisSource.id}::uuid,
          '2025-04-04', 0, 0, 0, 0, '2025-04-04T00:05:00+02')`,
  );
  expect((await incoming()).loomis.soldOre).toBe(16_900);
  // Läst dagen efter är den klar: 0 kr stämmer.
  await db().execute(sql`update public.vndy_daily_totals set synced_at = '2025-04-05T08:00:00+02'
    where organization_id = ${orgId}::uuid and day = '2025-04-04'`);
  expect((await incoming()).loomis.soldOre).toBe(12_000);
});

it("en dagssumma döljer inte köp från en annan källa på samma automat", async () => {
  await asUser(ownerUser, async (tx) => {
    const org = { organizationId: orgId };
    const [other] = await tx
      .insert(s.dataSources)
      .values({ ...org, provider: "awish_csv", name: "Annan källa" })
      .returning();
    const [sm] = await tx
      .insert(s.sourceMachines)
      .values({
        ...org,
        dataSourceId: other!.id,
        externalId: "ANNAN-1",
        externalName: "Annan",
        machineId: loomisMachine,
      })
      .returning();
    const [title] = await tx.select({ id: s.titles.id }).from(s.titles).limit(1);
    await tx.insert(s.orders).values({
      ...org,
      dataSourceId: other!.id,
      sourceMachineId: sm!.id,
      machineId: loomisMachine,
      externalId: "ANNAN-1",
      rawTitle: "Pokemon 151",
      titleId: title!.id,
      amountOre: 5_000,
      orderedAt: new Date("2025-04-04T10:00:00Z"),
      sourceHash: "annan-1",
    });
  });
  expect((await incoming()).loomis.soldOre).toBe(17_000);
});

it("dagar mellan två Loomis-utbetalningar visas som saknade", async () => {
  await expect(
    addLoomisPayoutFor(
      owner,
      { period: { start: "2025-04-05", end: "2025-04-12" }, amountOre: 100, paidOn: "2025-04-11" },
      TODAY,
    ),
  ).rejects.toThrow("Sista köpdagen");
  await addLoomisPayoutFor(
    owner,
    { period: { start: "2025-04-05", end: "2025-04-10" }, amountOre: 100, paidOn: "2025-04-11" },
    TODAY,
  );
  const v = (await incoming()).loomis;
  expect(v.gaps).toEqual([{ start: "2025-04-03", end: "2025-04-04", soldOre: 17_000 }]);
  expect(v).toMatchObject({ from: "2025-04-11", soldOre: 0, expectedOre: 0 });
  expect(v.days.map((d) => d.date)).toEqual(["2025-04-03", "2025-04-04"]);
});

it("en återbetalning i en Loomis-automat dras inte från Nayax", async () => {
  await db().execute(sql`update public.organization_settings set refunds_paid_via = 'nayax'
    where organization_id = ${orgId}::uuid`);
  const before = (await incoming()).nayax.expectedOre!;
  const refund = (machineId: string) =>
    asUser(ownerUser, (tx) =>
      tx.insert(s.incidents).values({
        organizationId: orgId,
        machineId,
        startedAt: new Date("2025-04-09T10:00:00Z"),
        kind: "refund",
        refundedOre: 1_000,
        refundedOn: "2025-04-09",
      }),
    );
  await refund(loomisMachine);
  expect((await incoming()).nayax.expectedOre).toBe(before);
  await refund(nayaxMachine);
  expect((await incoming()).nayax.expectedOre).toBe(before - 1_000);
});

it("läsare och påfyllare ser det inte", async () => {
  await expect(loadIncomingFor(reader, NOW)).rejects.toBeInstanceOf(AuthorizationError);
  await expect(loadIncomingFor(refiller, NOW)).rejects.toBeInstanceOf(AuthorizationError);
});
