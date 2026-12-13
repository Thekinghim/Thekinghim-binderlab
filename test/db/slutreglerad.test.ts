/**
 * Slutreglerad betalning (store_payments.settled_in_full, 20270103000000_slutreglerad.sql),
 * med det riktiga fallets siffror och påhittade butiker:
 *
 *   Butik A   50 % av vinsten, säljer från 14 okt. Kortavgift och moms 0.
 *   Butik B   10 % provision (håller oktober öppen: dess avräkning är obetald).
 *
 *   Betalningen 16 nov.: 10 089,32 kr för 14 okt.–14 nov. → oktober 8 388,08, november
 *   1 701,24. Sedan ändras inköpspriset: oktober blir 9 446,54, 1–14 nov. 3 423,60 och hela
 *   november 6 171,28.
 *
 *   Utan slutreglering: oktober "ska ha 1 058,46 till", november kvar 4 470,04.
 *   Slutreglerad: oktober ingen skillnad, november kvar 6 171,28 − 3 423,60 = 2 747,68, och
 *   på betalningen "Uppgjort enligt överenskommelse: 2 781 kr lägre än appens uträkning".
 *   Butiken ser aldrig slutregleringen eller skillnaden.
 */

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined, getAll: () => [], set: () => {} }),
}));
vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
  updateTag: vi.fn(),
  unstable_noStore: vi.fn(),
  unstable_cache: <T>(fn: T) => fn,
}));

import { listOrganizationsFor, withUserDbFor } from "@/server/access";
import { loadPayOverviewTx } from "@/server/payouts/balances";
import { queryStoreBasis } from "@/server/reports/sources";
import { queryAdvanceParts } from "@/server/settlements/advances-db";
import {
  deletePaymentFor,
  loadPaymentListFor,
  previewPaymentFor,
  registerPaymentFor,
  setPaymentSettledFor,
} from "@/server/settlements/payments";
import { queryPaidDrift, queryUnpaidSettlements } from "@/server/settlements/queries";
import {
  createMonthlySettlements,
  ensureSettlementsFor,
  loadSettlementPageFor,
  markSettlementPaidFor,
  refreshPaidLiveTx,
} from "@/server/settlements/service";

import {
  addMember,
  asPostgres,
  asUser,
  attempt,
  createMember,
  createOrg,
  createUser,
  db,
  one,
  rows,
  type TestUser,
} from "./helpers";
import { settlementId } from "./pengar-fixture";

const NOV = new Date("2026-11-16T10:00:00Z");
const DEC = new Date("2026-12-02T10:00:00Z");
const plain = (t: string) => t.replace(/[\u00a0\u202f\u2009]/g, " ");

interface Fx {
  orgId: string;
  ownerUser: TestUser;
  owner: { user: { userId: string; email: string }; organization: never };
  storeA: string;
  storeB: string;
  titleId: string;
  priceId: string;
}

let f: Fx;
let paymentId: string;
let oct: string;
let nov: string;

async function seed(): Promise<Fx> {
  const ownerUser = await createUser();
  const orgId = await createOrg(ownerUser, "Slutreglerad");
  const adminUser = await createUser();
  await addMember(orgId, adminUser, "admin");
  const setup = await asPostgres(async (tx) => {
    const id = async (q: ReturnType<typeof sql>) => (await one<{ id: string }>(tx, q)).id;
    const storeA = await id(
      sql`insert into public.stores (organization_id, name) values (${orgId}, 'Butik A') returning id`,
    );
    const storeB = await id(
      sql`insert into public.stores (organization_id, name) values (${orgId}, 'Butik B') returning id`,
    );
    await tx.execute(sql`insert into public.store_agreements
      (organization_id, store_id, valid_from, commission_base, commission_bp)
      values (${orgId}, ${storeA}, '2026-10-14', 'profit_after_costs', 5000),
             (${orgId}, ${storeB}, '2026-01-01', 'net_excl_vat', 1000)`);
    const m1 = await id(sql`insert into public.machines (organization_id, code, name, active_from)
        values (${orgId}, 'BL-A', 'BL-A', '2026-10-14') returning id`);
    const m2 = await id(sql`insert into public.machines (organization_id, code, name, active_from)
        values (${orgId}, 'BL-B', 'BL-B', '2026-01-01') returning id`);
    await tx.execute(sql`insert into public.machine_placements
      (organization_id, machine_id, store_id, valid_from)
      values (${orgId}, ${m1}, ${storeA}, '2026-10-14'), (${orgId}, ${m2}, ${storeB}, '2026-01-01')`);
    const titleId = await id(
      sql`insert into public.titles (organization_id, name) values (${orgId}, 'Pack') returning id`,
    );
    const priceId = await id(sql`insert into public.purchase_prices
        (organization_id, title_id, unit_cost_ore, valid_from)
        values (${orgId}, ${titleId}, 322384, '2026-10-01') returning id`);
    const sourceId = await id(sql`insert into public.data_sources (organization_id, provider, name)
        values (${orgId}, 'awish_csv', 'CSV') returning id`);
    let n = 0;
    const order = async (machine: string, day: string, ore: number) => {
      n += 1;
      await tx.execute(sql`insert into public.orders (organization_id, data_source_id, external_id,
          raw_title, title_id, ordered_at, amount_ore, machine_id, source_hash)
        values (${orgId}, ${sourceId}, ${`s-${n}`}, 'Pack', ${titleId}, ${`${day}T10:00:00Z`},
          ${ore}, ${machine}, ${`sh-${orgId.slice(0, 8)}-${n}`})`);
    };
    // Oktober hos A: 20 000 kr − 3 223,84 kr = 16 776,16 kr vinst → 8 388,08 kr.
    await order(m1, "2026-10-20", 2_000_000);
    // November hos A (räknas först efter prisändringen): 1–14 nov. och 15–30 nov.
    await order(m1, "2026-11-05", 795_412);
    await order(m1, "2026-11-20", 660_228);
    await order(m2, "2026-10-06", 30_000);
    return { storeA, storeB, titleId, priceId };
  });
  const user = { userId: ownerUser.id, email: ownerUser.email };
  const organization = (await listOrganizationsFor(user)).find((o) => o.id === orgId)!;
  return {
    orgId,
    ownerUser,
    owner: { user, organization } as never,
    ...setup,
  };
}

const rowOf = async (id: string, now: Date) =>
  (await loadSettlementPageFor(f.owner as never, now)).rows.find((r) => r.id === id)!;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOV });
  f = await seed();
  await ensureSettlementsFor(f.owner as never, NOV);
  oct = await settlementId(f.orgId, f.storeA, "2026-10");
}, 120_000);

afterAll(() => {
  vi.useRealTimers();
});

describe("betalningen 16 nov. och prisändringen", () => {
  it("oktober är 8 388,08 kr, betalningen delas 8 388,08 / 1 701,24 och täcker oktober", async () => {
    expect((await rowOf(oct, NOV)).amountOre).toBe(838_808);
    const res = await registerPaymentFor(
      f.owner as never,
      {
        storeId: f.storeA,
        paidOn: "2026-11-16",
        amountOre: 1_008_932,
        periodStart: "2026-10-14",
        periodEnd: "2026-11-14",
      },
      null,
      NOV,
    );
    paymentId = res.id;
    expect(res.parts.map((p) => p.amountOre)).toEqual([838_808, 170_124]);
    expect(res.settledMonths).toEqual(["2026-10"]);
    // Butik B:s oktober är obetald, så oktober är öppen.
    expect(res.closedMonths).toEqual([]);
  });

  it("inköpspriset ändras: oktober blir 9 446,54 kr och skiljer 1 058,46 kr", async () => {
    await asPostgres((tx) =>
      tx.execute(sql`update public.purchase_prices set unit_cost_ore = 110692
                     where id = ${f.priceId}`),
    );
    const row = await rowOf(oct, NOV);
    expect(row).toMatchObject({ paidOre: 838_808, liveOre: 944_654, differenceOre: 105_846 });
  });

  it("1 dec.: november 6 171,28 kr, förskottet 1 701,24, kvar 4 470,04", async () => {
    vi.setSystemTime(DEC);
    await createMonthlySettlements(db(), DEC, { organizationIds: [f.orgId] });
    nov = await settlementId(f.orgId, f.storeA, "2026-11");
    expect(await rowOf(nov, DEC)).toMatchObject({
      amountOre: 617_128,
      advanceOre: 170_124,
      leftOre: 447_004,
    });
  });
});

describe("slutreglerad", () => {
  it("markeras: oktober utan skillnad, november kvar 2 747,68, skillnaden en gång på betalningen", async () => {
    const res = await setPaymentSettledFor(f.owner as never, paymentId, true, DEC);
    expect(res.settledInFull).toBe(true);
    expect(plain(res.agreedText!)).toBe(
      "Uppgjort enligt överenskommelse: 2 781 kr lägre än appens uträkning.",
    );
    const octRow = await rowOf(oct, DEC);
    expect(octRow.differenceOre).toBe(0);
    expect(octRow.settledAdjustOre).toBe(105_846);
    const novRow = await rowOf(nov, DEC);
    expect(novRow).toMatchObject({ amountOre: 617_128, advanceOre: 342_360, leftOre: 274_768 });
    expect(plain(novRow.advanceText!)).toContain("Slutreglerat för 1–14 nov.");

    const list = await loadPaymentListFor(f.owner as never);
    const p = list.find((x) => x.id === paymentId)!;
    expect(p).toMatchObject({ settledInFull: true, agreedDifferenceOre: 278_082 });
  });

  it("Hem och Att göra: november 2 747,68 kr, ingen skillnad för oktober", async () => {
    const unpaid = await withUserDbFor(f.owner.user, (tx) =>
      queryUnpaidSettlements(tx, f.orgId, DEC),
    );
    expect(unpaid.find((u) => u.id === nov)?.amountOre).toBe(274_768);
    await asPostgres((tx) => refreshPaidLiveTx(tx, f.orgId, "2026-12-02", DEC));
    const drift = await withUserDbFor(f.owner.user, (tx) => queryPaidDrift(tx, f.orgId, DEC));
    expect(drift.find((d) => d.id === oct)).toBeUndefined();
  });

  it("utbetalningarnas saldon räknar samma regel (det täckta som betalt)", async () => {
    const parts = await withUserDbFor(f.owner.user, (tx) =>
      queryAdvanceParts(tx, f.orgId, f.storeA, DEC),
    );
    const novPart = parts.find((p) => p.month === "2026-11")!;
    expect(novPart).toMatchObject({ amountOre: 342_360, paidOre: 170_124, settled: true });
    const overview = await withUserDbFor(f.owner.user, (tx) => loadPayOverviewTx(tx, f.orgId));
    expect(overview.warnings.filter((w) => w.code === "STORE_OVERPAID")).toEqual([]);
  });

  it("stämmer också om inköpspriset ändras igen (räknas varje gång, inte fryst)", async () => {
    await asPostgres((tx) =>
      tx.execute(sql`update public.purchase_prices set unit_cost_ore = 100692
                     where id = ${f.priceId}`),
    );
    // Oktober: fortfarande ingen skillnad. November: 1–14 och hela månaden räknas om ihop.
    expect((await rowOf(oct, DEC)).differenceOre).toBe(0);
    const novRow = await rowOf(nov, DEC);
    // Vinsten per pack +100 kr → +50 kr butikens andel per order: 1–14 nov. 3 473,60, hela 6 271,28.
    expect(novRow).toMatchObject({ amountOre: 627_128, advanceOre: 347_360, leftOre: 279_768 });
    await asPostgres((tx) =>
      tx.execute(sql`update public.purchase_prices set unit_cost_ore = 110692
                     where id = ${f.priceId}`),
    );
  });

  it("det täckta sparas på betalningen; butiksrapporten för november räknar inte av det", async () => {
    // Det täckta sparas för butikens dokument när betalningen markeras (settled_cover).
    const cover = await one<{ cover: Record<string, number> }>(
      db(),
      sql`select settled_cover as cover from public.store_payments where id = ${paymentId}`,
    );
    expect(cover.cover).toEqual({ "2026-10": 944_654, "2026-11": 342_360 });
    const b = await withUserDbFor(f.owner.user, (tx) =>
      queryStoreBasis(
        tx,
        { id: f.orgId, name: "Slutreglerad", timeZone: "Europe/Stockholm" } as never,
        f.storeA,
        { start: "2026-11-01", end: "2026-11-30" } as never,
      ),
    );
    // Beslut 10 dec. 2026: rapporten visar bara andelen för de valda dagarna, aldrig vad
    // som betalats tidigare. Det som är kvar (2 797,68) står under Pengar, testet ovan.
    expect(b.payments).toEqual([]);
  });

  it("november betalas för hand: det som räknas som betalt är hela beloppet, ingen skillnad", async () => {
    const res = await markSettlementPaidFor(f.owner as never, nov, "2026-12-02", 617_128, DEC);
    expect(res.paidOre).toBe(617_128);
    const stored = await one<{ paid: string }>(
      db(),
      sql`select paid_amount_ore as paid from public.store_settlements where id = ${nov}`,
    );
    // Sparat: det som faktiskt betalats (1 701,24 + 2 747,68).
    expect(Number(stored.paid)).toBe(444_892);
    expect((await rowOf(nov, DEC)).differenceOre).toBe(0);
  });

  it("resten för november registreras efteråt som betalning: 2 747,68 kr får plats", async () => {
    // Det som betalades för hand utöver betalningarna är 4 448,92 − 1 701,24 = 2 747,68 kr
    // (kontant mot kontant), inte 4 448,92 − det täckta 3 423,60.
    const preview = await previewPaymentFor(
      f.owner as never,
      {
        storeId: f.storeA,
        paidOn: "2026-12-02",
        amountOre: 274_768,
        periodStart: "2026-11-15",
        periodEnd: "2026-11-30",
      },
      DEC,
    );
    expect(preview.parts.map((p) => p.amountOre)).toEqual([274_768]);
  });

  it("Att göra: skillnaden syns också när dagens uträkning är samma som det kontant betalda", async () => {
    // Det nattliga jobbet har sparat en uträkning som råkar vara samma som kontanterna
    // (4 448,92). Med slutregleringen räknas 6 171,28 som betalt: skillnad −1 722,36.
    await asPostgres((tx) =>
      tx.execute(sql`update public.store_settlements set live_amount_ore = 444892
                     where id = ${nov}`),
    );
    const drift = await withUserDbFor(f.owner.user, (tx) => queryPaidDrift(tx, f.orgId, DEC));
    expect(drift.find((d) => d.id === nov)?.differenceOre).toBe(-172_236);
    await asPostgres((tx) =>
      tx.execute(sql`update public.store_settlements set live_amount_ore = 617128
                     where id = ${nov}`),
    );
  });

  it("ångras: det betalda räknas som vanligt igen och skillnaderna syns", async () => {
    await setPaymentSettledFor(f.owner as never, paymentId, false, DEC);
    expect((await rowOf(oct, DEC)).differenceOre).toBe(105_846);
    expect((await rowOf(nov, DEC)).differenceOre).toBe(172_236);
    const p = (await loadPaymentListFor(f.owner as never)).find((x) => x.id === paymentId)!;
    expect(p).toMatchObject({ settledInFull: false, agreedText: null });
    // Och på igen för testerna nedan.
    await setPaymentSettledFor(f.owner as never, paymentId, true, DEC);
    expect((await rowOf(oct, DEC)).differenceOre).toBe(0);
  });
});

describe("vem som ser och ändrar slutregleringen", () => {
  let storeUser: TestUser;

  beforeAll(async () => {
    storeUser = await createUser();
    await asPostgres((tx) =>
      tx.execute(sql`insert into public.memberships (organization_id, user_id, role, store_id)
        values (${f.orgId}, ${storeUser.id}, 'store', ${f.storeA})`),
    );
  });

  it("butiken läser inte betalningarna, flaggan eller det täckta", async () => {
    const got = await asUser(storeUser, (tx) =>
      attempt(tx, (sp) =>
        rows(
          sp,
          sql`select settled_in_full, settled_cover from public.store_payments
              where organization_id = ${f.orgId}`,
        ),
      ),
    );
    expect(got.ok ? got.value : []).toHaveLength(0);
  });

  it("portalen: samma kolumner som förut, delen visas som det den räknas som", async () => {
    const own = await asUser(storeUser, (tx) =>
      rows(tx, sql`select * from public.portal_store_payments(${f.storeA}::uuid)`),
    );
    expect(Object.keys(own[0]!).sort()).toEqual(
      ["amount_ore", "month", "paid_on", "part_end", "part_start", "payment_id"].sort(),
    );
    const novPart = own.find((r) => String(r.part_start).startsWith("2026-11-01"));
    expect(Number(novPart?.amount_ore)).toBe(342_360);
    // Inget i portalens svar säger slutreglerad, uppgjort eller skillnad.
    expect(JSON.stringify(own)).not.toMatch(/settled|uppgjort|överenskommelse|cover/i);
  });

  it("läsaren och butiken kan inte ändra flaggan; ägaren kan inte ändra något annat", async () => {
    const viewer = await createMember(f.orgId, "viewer");
    for (const u of [viewer, storeUser]) {
      const res = await asUser(u, (tx) =>
        tx.execute(sql`update public.store_payments set settled_in_full = false
                       where id = ${paymentId} returning id`),
      );
      expect(Array.from(res)).toHaveLength(0);
    }
    const other = await asUser(f.ownerUser, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(sql`update public.store_payments set amount_ore = 1 where id = ${paymentId}`),
      ),
    );
    expect(other.ok).toBe(false);
    const sys = await asPostgres((tx) =>
      attempt(tx, (sp) =>
        sp.execute(sql`update public.store_payments set note = 'x' where id = ${paymentId}`),
      ),
    );
    expect(sys.ok).toBe(false);
    if (!sys.ok) expect(sys.code).toBe("BL082");
  });

  it("tjänsten nekar läsaren", async () => {
    const viewer = await createMember(f.orgId, "viewer");
    const user = { userId: viewer.id, email: viewer.email };
    const organization = (await listOrganizationsFor(user)).find((o) => o.id === f.orgId)!;
    await expect(
      setPaymentSettledFor({ user, organization } as never, paymentId, false, DEC),
    ).rejects.toThrow();
  });
});

describe("registrera som slutbetalning direkt", () => {
  it("kryssrutan sparar betalningen som slutreglerad", async () => {
    const res = await registerPaymentFor(
      f.owner as never,
      {
        storeId: f.storeB,
        paidOn: "2026-12-02",
        amountOre: 3_000,
        periodStart: "2026-10-01",
        periodEnd: "2026-10-31",
        settledInFull: true,
      },
      null,
      DEC,
    );
    const p = (await loadPaymentListFor(f.owner as never)).find((x) => x.id === res.id)!;
    expect(p.settledInFull).toBe(true);
    expect(p.agreedText).not.toBeNull();
  });
});

describe("en slutreglerad del på 0 kr", () => {
  it("tas betalningen bort blir månaden den täckte obetald igen", async () => {
    vi.setSystemTime(NOV);
    const g = await seed();
    await ensureSettlementsFor(g.owner as never, NOV);
    vi.setSystemTime(DEC);
    await createMonthlySettlements(db(), DEC, { organizationIds: [g.orgId] });
    const octB = await settlementId(g.orgId, g.storeB, "2026-10");
    // Oktober hos B (3 000 öre) betalas med en vanlig betalning.
    const p1 = await registerPaymentFor(
      g.owner as never,
      {
        storeId: g.storeB,
        paidOn: "2026-12-02",
        amountOre: 3_000,
        periodStart: "2026-10-01",
        periodEnd: "2026-10-31",
      },
      null,
      DEC,
    );
    // En slutreglerad betalning för okt.–nov.: oktober är redan betald, så dess del blir
    // 0 kr men räknas som det den täcker.
    const p2 = await registerPaymentFor(
      g.owner as never,
      {
        storeId: g.storeB,
        paidOn: "2026-12-02",
        amountOre: 100,
        periodStart: "2026-10-01",
        periodEnd: "2026-11-30",
        settledInFull: true,
      },
      null,
      DEC,
    );
    expect(p2.parts.map((p) => [p.month, p.amountOre])).toEqual([
      ["2026-10", 0],
      ["2026-11", 100],
    ]);
    const paidOn = async () =>
      (
        await one<{ paid_on: string | null }>(
          db(),
          sql`select paid_on::text from public.store_settlements where id = ${octB}`,
        )
      ).paid_on;
    // Den vanliga tas bort: oktober täcks fortfarande av den slutreglerade.
    await deletePaymentFor(g.owner as never, p1.id, DEC);
    expect(await paidOn()).not.toBeNull();
    // Den slutreglerade tas bort: inget täcker oktober längre.
    const res = await deletePaymentFor(g.owner as never, p2.id, DEC);
    expect(await paidOn()).toBeNull();
    expect(res.reopened).toContain("2026-10");
  });
});
