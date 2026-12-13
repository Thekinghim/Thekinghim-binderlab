/**
 * Kortsystem (Nayax och Loomis Pay), mot testdatabasen: varje automat har ett kortsystem och
 * varje utbetalning kommer från ett. Ekonomi → Kortsystem visar sålt och inkommet per system,
 * en utbetalning från Loomis skrivs in för hand och får ligga på samma dagar som Nayax, och
 * Nayax-avstämningen och frågan "Vad betalade Nayax?" räknar inte med Loomis-automaternas köp.
 */

import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";

import * as s from "@/db/schema";
import { AuthorizationError, listOrganizationsFor } from "@/server/access";
import {
  addLoomisPayoutFor,
  CardProviderError,
  loadCardProvidersFor,
} from "@/server/accounting/card-providers";
import {
  addManualPayoutFor,
  archivePayoutFor,
  loadPayoutQuestionFor,
  loadReconciliationFor,
} from "@/server/accounting/service";
import type { Viewer } from "@/server/data/core/loaders";
import { updateMachineFor } from "@/app/(app)/automater/_lib/service";

import {
  asUser,
  attempt,
  createMember,
  createOrg,
  createUser,
  db,
  rows,
  uniqueSuffix,
  type TestUser,
} from "./helpers";

const APRIL = { start: "2025-04-01", end: "2025-04-30" };
const TODAY = "2025-05-05";

let orgId: string;
let ownerUser: TestUser;
let owner: Viewer;
let reader: Viewer;
let refiller: Viewer;
let nayaxMachine: string;
let loomisMachine: string;

async function viewerFor(u: TestUser): Promise<Viewer> {
  const user = { userId: u.id, email: u.email };
  const organization = (await listOrganizationsFor(user)).find((o) => o.id === orgId);
  if (!organization) throw new Error("Saknar medlemskap");
  return { user, organization };
}

const payoutRows = () =>
  rows<{ reference: string; provider: string; amount_ore: string; archived: boolean }>(
    db(),
    sql`select reference, provider, amount_ore::text, archived_at is not null as archived
        from public.payouts where organization_id = ${orgId}::uuid order by created_at`,
  );

const summary = async (v: Viewer = owner) => {
  const view = await loadCardProvidersFor(v, APRIL);
  return Object.fromEntries(view.providers.map((p) => [p.provider, p]));
};

beforeAll(async () => {
  ownerUser = await createUser(`kort-agare-${uniqueSuffix()}@test.binderlab.se`);
  orgId = await createOrg(ownerUser, `Kortsystem ${uniqueSuffix()}`);
  owner = await viewerFor(ownerUser);
  reader = await viewerFor(await createMember(orgId, "viewer"));
  refiller = await viewerFor(await createMember(orgId, "refiller"));
  await asUser(ownerUser, async (tx) => {
    const org = { organizationId: orgId };
    const machines = await tx
      .insert(s.machines)
      .values([
        { ...org, code: "BL-001", name: "Automat 1", activeFrom: "2025-01-01" },
        { ...org, code: "BL-002", name: "Automat 2", activeFrom: "2025-01-01" },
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

describe("kortsystem per automat", () => {
  it("allt är Nayax från början", async () => {
    const p = await summary();
    expect(p.nayax).toMatchObject({ machines: 2, orders: 14, salesOre: 68_600, receivedOre: 0 });
    expect(p.loomis).toMatchObject({ machines: 0, orders: 0, salesOre: 0, receivedOre: 0 });
    const q = await loadPayoutQuestionFor(owner, TODAY);
    expect(q?.expected).toMatchObject({ orders: 14, salesOre: 68_600 });
  });

  it("databasen nekar ett okänt kortsystem", async () => {
    const res = await asUser(ownerUser, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(sql`update public.machines set payment_provider = 'swish'
                       where organization_id = ${orgId}::uuid`),
      ),
    );
    expect(res.ok).toBe(false);
  });

  it("ägaren sätter Loomis Pay på en automat; köpen följer med", async () => {
    const res = await updateMachineFor(owner, {
      machineId: loomisMachine,
      name: "Automat 2",
      activeFrom: "2025-01-01",
      paymentProvider: "loomis",
    });
    expect(res.ok).toBe(true);
    const p = await summary();
    expect(p.nayax).toMatchObject({ machines: 1, orders: 10, salesOre: 49_000 });
    expect(p.loomis).toMatchObject({ machines: 1, orders: 4, salesOre: 19_600 });
  });

  it("frågan om Nayax räknar inte med Loomis-automatens köp", async () => {
    const q = await loadPayoutQuestionFor(owner, TODAY);
    expect(q?.expected).toMatchObject({ orders: 10, salesOre: 49_000 });
  });

  it("påfyllaren ser inte vyn", async () => {
    await expect(loadCardProvidersFor(refiller, APRIL)).rejects.toBeInstanceOf(AuthorizationError);
  });
});

describe("utbetalning från Loomis", () => {
  it("läsaren får inte spara; ogiltiga svar sparar ingenting", async () => {
    await expect(
      addLoomisPayoutFor(reader, { period: APRIL, amountOre: 19_000, paidOn: "2025-05-02" }, TODAY),
    ).rejects.toBeInstanceOf(AuthorizationError);
    const bad = [
      { period: APRIL, amountOre: 0, paidOn: "2025-05-02" },
      { period: APRIL, amountOre: 19_000, paidOn: "2025-05-06" },
      { period: APRIL, amountOre: 19_000, paidOn: "2025-03-31" },
      { period: { start: "2025-04-30", end: "2025-04-01" }, amountOre: 19_000, paidOn: TODAY },
      { period: { start: "2025-05-01", end: "2025-05-06" }, amountOre: 19_000, paidOn: TODAY },
    ];
    for (const input of bad) {
      await expect(addLoomisPayoutFor(owner, input, TODAY)).rejects.toBeInstanceOf(
        CardProviderError,
      );
    }
    expect(await payoutRows()).toEqual([]);
  });

  it("Nayax och Loomis får ligga på samma dagar", async () => {
    const nayax = await addManualPayoutFor(
      owner,
      { period: APRIL, amountOre: 47_000, paidOn: "2025-05-02" },
      TODAY,
    );
    // Väntat räknas bara på Nayax-automaten (tio order).
    expect(nayax.expectedOre).toBeLessThanOrEqual(49_000);
    expect(nayax.expectedOre).toBeGreaterThan(40_000);
    const loomis = await addLoomisPayoutFor(
      owner,
      { period: APRIL, amountOre: 19_000, paidOn: "2025-05-03" },
      TODAY,
    );
    expect(loomis.reference).toBe("Loomis 2025-04");
    expect(await payoutRows()).toEqual([
      { reference: "Inskriven 2025-04", provider: "nayax", amount_ore: "47000", archived: false },
      { reference: "Loomis 2025-04", provider: "loomis", amount_ore: "19000", archived: false },
    ]);
  });

  it("samma svar igen ger samma rad; andra belopp samma dagar nekas", async () => {
    const again = await addLoomisPayoutFor(
      owner,
      { period: APRIL, amountOre: 19_000, paidOn: "2025-05-03" },
      TODAY,
    );
    expect(again.reference).toBe("Loomis 2025-04");
    await expect(
      addLoomisPayoutFor(
        owner,
        {
          period: { start: "2025-04-15", end: "2025-04-20" },
          amountOre: 500,
          paidOn: "2025-05-03",
        },
        TODAY,
      ),
    ).rejects.toThrow(/Loomis 2025-04/);
    expect(await payoutRows()).toHaveLength(2);
  });

  it("vyn visar inkommet per system, i månaden pengarna kom", async () => {
    const may = await loadCardProvidersFor(reader, { start: "2025-04-01", end: "2025-05-31" });
    const by = Object.fromEntries(may.providers.map((p) => [p.provider, p]));
    expect(by.nayax).toMatchObject({ salesOre: 49_000, receivedOre: 47_000, payouts: 1 });
    expect(by.loomis).toMatchObject({ salesOre: 19_600, receivedOre: 19_000, payouts: 1 });
    expect(may.months.map((m) => m.month)).toEqual(["2025-04", "2025-05"]);
    expect(may.months[1]!.byProvider.loomis).toMatchObject({ salesOre: 0, receivedOre: 19_000 });
    expect(may.payouts.map((p) => p.reference)).toEqual(["Loomis 2025-04", "Inskriven 2025-04"]);
    // I april kom inga pengar.
    expect((await summary()).loomis).toMatchObject({ receivedOre: 0, payouts: 0 });
  });

  it("Nayax-avstämningen ser bara Nayax utbetalning och Nayax-automatens köp", async () => {
    const rec = await loadReconciliationFor(owner, APRIL);
    expect(rec.payouts.map((p) => p.reference)).toEqual(["Inskriven 2025-04"]);
    expect(rec.result?.payouts).toHaveLength(1);
    expect(rec.result?.payouts[0]?.expected).toMatchObject({ orders: 10, salesOre: 49_000 });
    // Ingen ny fråga för april: Nayax har en utbetalning där.
    expect(await loadPayoutQuestionFor(owner, TODAY)).toBeNull();
  });

  it("en arkiverad Loomis-utbetalning räknas inte och dagarna blir lediga", async () => {
    const [row] = await rows<{ id: string }>(
      db(),
      sql`select id from public.payouts
          where organization_id = ${orgId}::uuid and provider = 'loomis'`,
    );
    await archivePayoutFor(owner, { id: row!.id, note: "Fel belopp" });
    const may = await loadCardProvidersFor(owner, { start: "2025-04-01", end: "2025-05-31" });
    expect(may.providers.find((p) => p.provider === "loomis")).toMatchObject({
      receivedOre: 0,
      payouts: 0,
    });
    const next = await addLoomisPayoutFor(
      owner,
      { period: APRIL, amountOre: 19_100, paidOn: "2025-05-03" },
      TODAY,
    );
    expect(next.reference).toBe("Loomis 2025-04");
  });
});
