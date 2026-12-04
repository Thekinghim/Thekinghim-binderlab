/**
 * En hel dag som den 4 december 2026 (20270105000100_nayax.sql, src/server/nayax): Awish
 * registrerar köpen fram till 14:50 svensk tid, sedan saknas många; saldot ger preliminära order
 * för en del, Nayax har alla. Mot testdatabasen, låtsas-Awish och låtsas-Nayax (Lynx). Inga anrop
 * till riktiga Nayax eller Awish.
 *
 * - Fil från Nayax (svenska rubriker, semikolon, lokal tid): 22 avräknade köp (de 8 från Awish
 *   några sekunder ifrån, de 4 preliminära, 10 som både Awish och saldot missade), ett nekat och
 *   en återbetalning. Dagens summa blir exakt Nayax netto, varje preliminär order ersätts en gång,
 *   lagret dras en gång per köp med känd titel.
 * - Samma köp igen som xlsx med engelska rubriker: ingenting ändras.
 * - Awishs sena order för några av köpen: summan står kvar, inget räknas dubbelt.
 * - Samma dag via Lynx API (låtsas-Nayax): samma utfall.
 */

import ExcelJS from "exceljs";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as s from "../../src/db/schema";
import { listOrganizationsFor } from "../../src/server/access";
import { createAwishClient } from "../../src/server/awish/grpc-client";
import { saveAwishCredentialsFor } from "../../src/server/awish/manage";
import { syncAwishSource } from "../../src/server/awish/sync";
import {
  fakeOrder,
  startFakeAwish,
  type FakeAwish,
  type FakeProduct,
} from "../../src/server/awish/testing/fake-server";
import type { Viewer } from "../../src/server/data/core/loaders";
import { createLynxClient } from "../../src/server/nayax/lynx";
import { pollNayaxSource } from "../../src/server/nayax/lynx-sync";
import { saveNayaxTokenFor, uploadNayaxFileFor } from "../../src/server/nayax/manage";
import { startFakeLynx, type FakeLynx } from "../../src/server/nayax/testing/fake-lynx";

import { asUser, createOrg, createUser, db, one, rows, type TestUser } from "./helpers";

vi.mock("server-only", () => ({}));

const enc = (text: string) => new TextEncoder().encode(text);
const utc = (hhmmss: string) => new Date(`2026-12-04T${hhmmss}Z`);
/** Awish-tid (Asia/Shanghai). */
const awishTime = (d: Date) =>
  new Date(d.getTime() + 8 * 3_600_000).toISOString().slice(0, 19).replace("T", " ");
/** Svensk tid i december (UTC+1), som Nayax Core visar den. */
const swedish = (d: Date) =>
  new Date(d.getTime() + 3_600_000).toISOString().slice(0, 19).replace("T", " ");
const plus = (d: Date, seconds: number) => new Date(d.getTime() + seconds * 1000);

const GOODS = [
  { channel: "A1", good: "Surging Sparks", price: 79 },
  { channel: "A2", good: "Prismatic Evolution", price: 129 },
  { channel: "A3", good: "Fusion Strike", price: 59 },
  { channel: "A4", good: "Stellar Crown", price: 99 },
  { channel: "A5", good: "Paldean Fates", price: 99 },
] as const;
type Good = (typeof GOODS)[number]["good"];
const priceOf = (g: Good) => GOODS.find((x) => x.good === g)!.price;
const productIdOf = (g: Good) => String(11 + GOODS.findIndex((x) => x.good === g));

const PRODUCTS = (): FakeProduct[] =>
  GOODS.map((g) => ({
    channel: g.channel,
    good: g.good,
    current: 20,
    capacity: 30,
    price: `${g.price}.00`,
  }));

async function viewerFor(u: TestUser, orgId: string): Promise<Viewer> {
  const user = { userId: u.id, email: u.email };
  const organization = (await listOrganizationsFor(user)).find((o) => o.id === orgId);
  if (!organization) throw new Error("Saknar medlemskap");
  return { user, organization };
}

interface Day {
  fake: FakeAwish;
  owner: TestUser;
  orgId: string;
  now: Date;
  run: () => ReturnType<typeof syncAwishSource>;
  levels: () => Promise<Record<string, number>>;
  viewer: () => Promise<Viewer>;
  awish: (id: number, good: Good, at: Date) => void;
  drop: (good: Good, n: number) => void;
}

async function startDay(code: string): Promise<Day> {
  const fake = await startFakeAwish({
    machines: [{ id: "2", name: "Butiken", machine_no: "163273xx" }],
    orders: [],
    products: { "2": PRODUCTS() },
  });
  const owner = await createUser();
  const orgId = await createOrg(owner);
  const [machine] = await asUser(owner, (tx) =>
    tx
      .insert(s.machines)
      .values({ organizationId: orgId, code, name: "Butiken", activeFrom: "2026-10-01" })
      .returning(),
  );
  const machineId = machine!.id;
  const locationId = (
    await one<{ id: string }>(
      db(),
      sql`select id from public.stock_locations where machine_id = ${machineId}::uuid`,
    )
  ).id;
  const { dataSourceId } = await saveAwishCredentialsFor(await viewerFor(owner, orgId), {
    appId: fake.state.appId,
    appSecret: fake.state.appSecret,
    appKey: fake.state.appKey,
  });
  const connect = (creds: { appId: string; appSecret: string; appKey: string }) =>
    createAwishClient(creds, { address: fake.address, tls: false, sleep: async () => {} });
  const slot = (g: Good) => fake.state.products["2"]!.find((p) => p.good === g)!;
  const day: Day = {
    fake,
    owner,
    orgId,
    now: utc("07:00:00"),
    run: () =>
      syncAwishSource(
        { db: db(), connect, now: () => day.now },
        { dataSourceId, trigger: "manual" },
      ),
    levels: async () =>
      Object.fromEntries(
        (
          await rows<{ name: string; quantity: number }>(
            db(),
            sql`select t.name, sl.quantity from public.stock_levels sl
                join public.titles t on t.id = sl.title_id
                where sl.location_id = ${locationId}::uuid order by t.name`,
          )
        ).map((r) => [r.name, r.quantity]),
      ),
    viewer: () => viewerFor(owner, orgId),
    awish: (id, good, at) => {
      fake.state.orders.push(
        fakeOrder(id, {
          title: good,
          amount: `${priceOf(good)}.00`,
          records: [{ productId: productIdOf(good), quantity: "1", price: `${priceOf(good)}.00` }],
          payTime: awishTime(at),
          date: "2026-12-04",
        }),
      );
    },
    drop: (good, n) => {
      slot(good).current -= n;
    },
  };
  const first = await day.run();
  if (!first.ok) throw new Error(first.message ?? "Synken misslyckades.");
  await db().execute(
    sql`update public.source_machines set machine_id = ${machineId}::uuid
        where data_source_id = ${dataSourceId}::uuid and external_id = '2'`,
  );
  return day;
}

/** Dagens räknade köp (inte testköp, inte ersatta): antal och kronor. */
async function dayTotal(orgId: string) {
  return one<{ n: number; kr: number }>(
    db(),
    sql`select count(*)::int as n, coalesce(sum(amount_ore) / 100, 0)::int as kr
        from public.orders
        where organization_id = ${orgId}::uuid and test_purchase_at is null
          and ordered_at >= '2026-12-03T23:00:00Z' and ordered_at < '2026-12-04T23:00:00Z'`,
  );
}

async function ordersOf(orgId: string) {
  return rows<{
    provider: string;
    external_id: string;
    title: string | null;
    amount_ore: number;
    counted: boolean;
    replaced: boolean;
    sale_events: number;
  }>(
    db(),
    sql`select ds.provider::text as provider, o.external_id, t.name as title,
               o.amount_ore::int as amount_ore, (o.test_purchase_at is null) as counted,
               (o.replaced_by_order_id is not null) as replaced,
               (select count(*)::int from public.stock_events e
                 where e.organization_id = o.organization_id and e.order_id = o.id) as sale_events
        from public.orders o
        join public.data_sources ds on ds.organization_id = o.organization_id and ds.id = o.data_source_id
        left join public.titles t on t.id = o.title_id
        where o.organization_id = ${orgId}::uuid
        order by o.ordered_at, o.external_id`,
  );
}

/** Lagret stämmer: varje räknat köp med titel har exakt en försäljningshändelse, inga andra har någon. */
async function stockConsistent(orgId: string) {
  const orders = await ordersOf(orgId);
  const wrong = orders.filter(
    (o) => o.sale_events !== (o.counted && !o.replaced && o.title !== null ? 1 : 0),
  );
  return wrong.map((o) => `${o.provider}:${o.external_id}:${o.sale_events}`);
}

/** Försålt per titel enligt de räknade köpen. */
async function soldByTitle(orgId: string) {
  const orders = await ordersOf(orgId);
  const sold: Record<string, number> = {};
  for (const o of orders) {
    if (o.counted && !o.replaced && o.title) sold[o.title] = (sold[o.title] ?? 0) + 1;
  }
  return sold;
}

/** Uttag ur vårt lager som synken tolkat som påfyllning ("Awish-påfyllning …"). */
async function warehouseOut(orgId: string) {
  return rows<{ name: string; quantity: number }>(
    db(),
    sql`select t.name, e.quantity from public.stock_events e
        join public.titles t on t.id = e.title_id
        where e.organization_id = ${orgId}::uuid and e.kind = 'adjustment' and e.source = 'awish'
        order by t.name`,
  );
}

interface Sale {
  id: string;
  good: Good;
  at: Date;
  status?: "Settled" | "Declined";
}

/**
 * Dagens köp enligt Nayax. Awish registrerar köpen fram till 13:50 UTC (14:50 svensk tid).
 * Efter 14:00 UTC sjunker Awish saldo för fyra köp (preliminära order), resten missas helt
 * (Awish saldo står still).
 */
const AWISH: { id: number; good: Good; at: Date }[] = [
  { id: 7001, good: "Surging Sparks", at: utc("08:00:00") },
  { id: 7002, good: "Prismatic Evolution", at: utc("08:30:00") },
  { id: 7003, good: "Fusion Strike", at: utc("09:15:00") },
  { id: 7004, good: "Stellar Crown", at: utc("10:00:00") },
  { id: 7005, good: "Surging Sparks", at: utc("11:20:00") },
  { id: 7006, good: "Paldean Fates", at: utc("12:05:00") },
  { id: 7007, good: "Prismatic Evolution", at: utc("13:00:00") },
  { id: 7008, good: "Fusion Strike", at: utc("13:50:00") },
];
const OFFSETS = [3, -4, 7, 2, -6, 5, 9, -2];
const SALES: Sale[] = [
  ...AWISH.map((a, i) => ({ id: `95${a.id}`, good: a.good, at: plus(a.at, OFFSETS[i]!) })),
  // Fyra som saldot ser (preliminära order).
  { id: "9580001", good: "Surging Sparks", at: utc("14:05:12") },
  { id: "9580002", good: "Surging Sparks", at: utc("14:21:40") },
  { id: "9580003", good: "Fusion Strike", at: utc("14:47:03") },
  { id: "9580004", good: "Prismatic Evolution", at: utc("15:12:30") },
  // Tio som både Awish och saldot missade.
  { id: "9590001", good: "Surging Sparks", at: utc("15:40:00") },
  { id: "9590002", good: "Prismatic Evolution", at: utc("15:52:10") },
  { id: "9590003", good: "Fusion Strike", at: utc("16:05:00") },
  { id: "9590004", good: "Stellar Crown", at: utc("16:18:05") },
  { id: "9590005", good: "Surging Sparks", at: utc("16:30:30") },
  { id: "9590006", good: "Prismatic Evolution", at: utc("16:44:00") },
  { id: "9590007", good: "Paldean Fates", at: utc("17:01:00") },
  { id: "9590008", good: "Fusion Strike", at: utc("17:20:00") },
  { id: "9590009", good: "Surging Sparks", at: utc("17:35:00") },
  { id: "9590010", good: "Prismatic Evolution", at: utc("17:50:00") },
  // Nekat kort.
  { id: "9599001", good: "Surging Sparks", at: utc("16:10:00"), status: "Declined" },
];
/** Återbetalning av 9590009 (köpet räknas inte). */
const REFUND = { id: "9599002", of: "9590009", at: utc("17:40:00") };

const SETTLED = SALES.filter((x) => x.status !== "Declined");
const NET = SETTLED.filter((x) => x.id !== REFUND.of);
const NET_KR = NET.reduce((sum, x) => sum + priceOf(x.good), 0);

function swedishCsv(code: string): string {
  const kr = (n: number) => `${n},00`;
  const lines = [
    "Rapport: Transaktioner;;;;;;;",
    "Transaktions-ID;Ursprungligt transaktions-ID;Automat;Produkt;Avräknat belopp;Valuta;Transaktionsdatum;Status",
    ...SALES.map((x) =>
      [x.id, "", code, "", kr(priceOf(x.good)), "SEK", swedish(x.at), x.status ?? "Settled"].join(
        ";",
      ),
    ),
    [REFUND.id, REFUND.of, code, "", "-79,00", "SEK", swedish(REFUND.at), "Refunded"].join(";"),
  ];
  return lines.join("\r\n");
}

async function englishXlsx(code: string): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Transactions");
  ws.addRow([
    "Transaction ID",
    "Original Transaction ID",
    "Machine Name",
    "Product Name",
    "Settlement Value",
    "Currency",
    "Machine AuTime",
    "Status",
  ]);
  for (const x of SALES) {
    ws.addRow([
      Number(x.id),
      null,
      code,
      null,
      priceOf(x.good),
      "SEK",
      swedish(x.at),
      x.status ?? "Settled",
    ]);
  }
  ws.addRow([
    Number(REFUND.id),
    Number(REFUND.of),
    code,
    null,
    -79,
    "SEK",
    swedish(REFUND.at),
    "Refunded",
  ]);
  return new Uint8Array(await wb.xlsx.writeBuffer());
}

/** Awish fram till 14:50 och saldot efter: 8 Awish-order, 4 preliminära order. */
async function awishPart(day: Day) {
  for (const a of AWISH) {
    day.awish(a.id, a.good, a.at);
    day.drop(a.good, 1);
  }
  day.now = utc("13:55:00");
  const r = await day.run();
  expect(r.ok, r.message ?? "").toBe(true);
  expect(r.stock?.missingSales).toBeUndefined();
  // Awish slutar registrera köp: saldot sjunker utan order.
  day.drop("Surging Sparks", 2);
  day.now = utc("14:30:00");
  expect((await day.run()).stock).toMatchObject({ missingSales: 2 });
  day.drop("Fusion Strike", 1);
  day.now = utc("15:00:00");
  expect((await day.run()).stock).toMatchObject({ missingSales: 1 });
  day.drop("Prismatic Evolution", 1);
  day.now = utc("15:30:00");
  expect((await day.run()).stock).toMatchObject({ missingSales: 1 });
  const gaps = (await ordersOf(day.orgId)).filter((o) => o.provider === "awish_stock_gap");
  expect(gaps).toHaveLength(4);
  expect(await dayTotal(day.orgId)).toEqual({ n: 12, kr: 732 + 346 });
}

/** Sena Awish-order: ett köp som ersatte en preliminär, två nya (ett med okänd titel). */
async function lateAwish(day: Day) {
  day.awish(7101, "Surging Sparks", utc("14:05:00"));
  day.awish(7102, "Prismatic Evolution", utc("15:52:00"));
  day.awish(7103, "Stellar Crown", utc("16:18:00"));
  day.now = utc("18:10:00");
  const r = await day.run();
  expect(r.ok, r.message ?? "").toBe(true);
  expect(await dayTotal(day.orgId)).toEqual({ n: NET.length, kr: NET_KR });
  const orders = await ordersOf(day.orgId);
  for (const id of ["7101", "7102", "7103"]) {
    expect(orders.find((o) => o.external_id === id)).toMatchObject({ counted: true });
  }
  expect(await stockConsistent(day.orgId)).toEqual([]);
}

describe("Dagen den 4 december: fil från Nayax", () => {
  const CODE = "BL-171";
  let day: Day;

  beforeAll(async () => {
    day = await startDay(CODE);
    await awishPart(day);
  });
  afterAll(async () => {
    await day.fake.stop();
  });

  it("filen: dagens summa är exakt Nayax netto, varje preliminär ersatt en gång", async () => {
    expect(SETTLED).toHaveLength(22);
    expect(NET_KR).toBe(1939);
    day.now = utc("18:00:00");
    const up = await uploadNayaxFileFor(
      await day.viewer(),
      { name: "Transaktioner 2026-12-04.csv", bytes: enc(swedishCsv(CODE)) },
      { serviceDb: db() },
    );
    expect(up.skipped.declined).toBe(1);
    expect(up.summary).toMatchObject({
      alreadyKnown: 0,
      matchedAwish: 8,
      replacedGap: 4,
      created: 9,
      untitled: 2,
      unmapped: 0,
      refunded: 1,
      refundedCounted: 0,
      gapsWithoutNayax: 0,
    });
    expect(await dayTotal(day.orgId)).toEqual({ n: NET.length, kr: NET_KR });

    const orders = await ordersOf(day.orgId);
    const gaps = orders.filter((o) => o.provider === "awish_stock_gap");
    expect(gaps.map((g) => [g.counted, g.replaced, g.sale_events])).toEqual(
      Array(4).fill([false, true, 0]),
    );
    const replacements = await one<{ n: number; distinct_by: number }>(
      db(),
      sql`select count(*)::int as n, count(distinct replaced_by_order_id)::int as distinct_by
          from public.orders o join public.data_sources ds on ds.id = o.data_source_id
          where o.organization_id = ${day.orgId}::uuid and ds.provider = 'awish_stock_gap'`,
    );
    expect(replacements).toEqual({ n: 4, distinct_by: 4 });
    expect(orders.filter((o) => o.provider === "nayax" && o.counted)).toHaveLength(13);
    expect(orders.find((o) => o.external_id === REFUND.of)).toBeUndefined();
    expect(await stockConsistent(day.orgId)).toEqual([]);
    // Lagret: start 20 minus räknade köp med titel (okända titlar dras inte).
    const sold = await soldByTitle(day.orgId);
    expect(sold).toEqual({
      "Surging Sparks": 6,
      "Prismatic Evolution": 6,
      "Fusion Strike": 5,
      "Stellar Crown": 1,
      "Paldean Fates": 1,
    });
    expect(await day.levels()).toEqual({
      "Fusion Strike": 15,
      "Paldean Fates": 19,
      "Prismatic Evolution": 14,
      "Stellar Crown": 19,
      "Surging Sparks": 14,
    });
  });

  it("samma köp igen som xlsx med engelska rubriker: ingenting ändras", async () => {
    const before = await ordersOf(day.orgId);
    const again = await uploadNayaxFileFor(
      await day.viewer(),
      { name: "Transactions.xlsx", bytes: await englishXlsx(CODE) },
      { serviceDb: db() },
    );
    expect(again.summary).toMatchObject({
      matchedAwish: 0,
      replacedGap: 0,
      created: 0,
      createdOre: 0,
    });
    expect(await ordersOf(day.orgId)).toEqual(before);
    expect(await dayTotal(day.orgId)).toEqual({ n: NET.length, kr: NET_KR });
  });

  it("Awish-synken med stillastående saldo: inget påhittat uttag ur vårt lager", async () => {
    day.now = utc("18:05:00");
    const r = await day.run();
    expect(r.ok, r.message ?? "").toBe(true);
    expect(await warehouseOut(day.orgId)).toEqual([]);
    expect(await dayTotal(day.orgId)).toEqual({ n: NET.length, kr: NET_KR });
  });

  it("Awishs sena order: summan är fortfarande Nayax netto, inget räknas dubbelt", async () => {
    await lateAwish(day);
    expect(await warehouseOut(day.orgId)).toEqual([]);
    const orders = await ordersOf(day.orgId);
    for (const id of ["9580001", "9590002", "9590004"]) {
      expect(orders.find((o) => o.external_id === id)).toMatchObject({
        replaced: true,
        counted: false,
        sale_events: 0,
      });
    }
    // Stellar Crown fick sin titel från Awish.
    expect((await soldByTitle(day.orgId))["Stellar Crown"]).toBe(2);
  });

  it("Awish saldo kommer ikapp: inga nya preliminära order, köpen räknas en gång", async () => {
    // Köpen efter 15:30 som Awish saldo inte visade (de med känd titel).
    day.drop("Surging Sparks", 2); // 9590009 återbetalades (inget pack ut)
    day.drop("Prismatic Evolution", 3);
    day.drop("Fusion Strike", 2);
    day.drop("Stellar Crown", 1);
    day.drop("Paldean Fates", 1);
    day.now = utc("18:20:00");
    const r = await day.run();
    expect(r.ok, r.message ?? "").toBe(true);
    expect(r.stock?.missingSales).toBeUndefined();
    expect(await dayTotal(day.orgId)).toEqual({ n: NET.length, kr: NET_KR });
    expect(await warehouseOut(day.orgId)).toEqual([]);
    expect(await day.levels()).toEqual({
      "Fusion Strike": 15,
      "Paldean Fates": 18,
      "Prismatic Evolution": 14,
      "Stellar Crown": 18,
      "Surging Sparks": 14,
    });
  });
});

describe("Dagen den 4 december: Lynx API (låtsas-Nayax)", () => {
  const CODE = "BL-172";
  const TOKEN = "lynx-test-token-dag-0123456789abcdef";
  let day: Day;
  let lynx: FakeLynx;

  beforeAll(async () => {
    day = await startDay(CODE);
    await awishPart(day);
    lynx = await startFakeLynx(TOKEN);
    lynx.machines.push({ MachineID: 942172, MachineName: `Binderlab ${CODE}` });
  });
  afterAll(async () => {
    await day.fake.stop();
    await lynx.close();
  });

  it("hämtningen: dagens summa är exakt Nayax, sena Awish-order räknas inte dubbelt", async () => {
    await saveNayaxTokenFor(await day.viewer(), { token: TOKEN }, { serviceDb: db() });
    const source = await one<{ id: string }>(
      db(),
      sql`select id from public.data_sources
          where organization_id = ${day.orgId}::uuid and provider = 'nayax'`,
    );
    lynx.sales.set(
      942172,
      NET.map((x) => ({
        TransactionID: Number(x.id),
        MachineID: 942172,
        SettlementValue: priceOf(x.good),
        CurrencyCode: "SEK",
        AuthorizationDateTimeGMT: x.at.toISOString().slice(0, 19),
      })),
    );
    const deps = {
      db: db(),
      connect: (token: string) => createLynxClient(token, { baseUrl: lynx.baseUrl }),
      now: () => day.now,
    };
    day.now = utc("18:00:00");
    const first = await pollNayaxSource(deps, source.id);
    expect(first).toMatchObject({ ok: true, machines: 1 });
    expect(first.summary).toMatchObject({ matchedAwish: 8, replacedGap: 4, created: 9 });
    expect(await dayTotal(day.orgId)).toEqual({ n: NET.length, kr: NET_KR });
    expect(await stockConsistent(day.orgId)).toEqual([]);
    const before = await ordersOf(day.orgId);
    const again = await pollNayaxSource(deps, source.id);
    expect(again).toMatchObject({ ok: true, summary: null });
    expect(await ordersOf(day.orgId)).toEqual(before);

    await lateAwish(day);
    expect(await warehouseOut(day.orgId)).toEqual([]);
    // Nästa hämtning efter de sena orderna ändrar inget.
    day.now = utc("18:15:00");
    expect(await pollNayaxSource(deps, source.id)).toMatchObject({ ok: true, summary: null });
    expect(await dayTotal(day.orgId)).toEqual({ n: NET.length, kr: NET_KR });
  });
});
