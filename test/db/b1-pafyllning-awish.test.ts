/**
 * Batch 1: varje påfyllning når Awish, eller säger tydligt att den inte gjorde det.
 * Mot testdatabasen med en låtsas-Awish (webbpanelen); aldrig riktiga Awish.
 *
 * - Lager: en påfyllning i en Awish-automat väntar tills sändningen gått fram, Awish får det
 *   nya antalet, och nästa läsning skriver inte tillbaka det gamla. Vårt lager dras en gång.
 * - Samma påfyllning två gånger (samma id, svaret försvann) blir en.
 * - Klar, Ångra och nästa läsning: vårt lager är som före påfyllningen, och automaten visar
 *   inte de ångrade packen. När Awish rättats slutar ångringen vänta.
 * - Räkna om till färre än Awish visar: läsningen skriver inte tillbaka Awishs antal och drar
 *   inget ur lagret.
 * - En automat som inte är kopplad i Awish: beskedet är "manual" och automation_log sparar det.
 */

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as s from "../../src/db/schema";
import { listOrganizationsFor } from "../../src/server/access";
import type { Viewer } from "../../src/server/data/core/loaders";

import {
  asUser,
  createMember,
  createOrg,
  createUser,
  db,
  one,
  rows,
  type TestUser,
} from "./helpers";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => {}, revalidateTag: () => {} }));

const { saveAwishCredentialsFor, saveAwishWebCredentialsFor, setAwishWebPushFor } =
  await import("../../src/server/awish/manage");
const { startFakeAwishWeb } = await import("../../src/server/awish/testing/fake-web-server");
const { createAwishWebClient } = await import("../../src/server/awish/web-client");
const { pushMachinesToAwish } = await import("../../src/server/awish/web-service");
const { applyMachineStock } = await import("../../src/server/awish/stock");
const { syncRefillsFor, undoRefillItems } = await import("../../src/server/data/field-refills");
const followup = await import("../../src/server/awish/refill-followup");
const { registerRefillFor, registerCountFor } =
  await import("../../src/app/(app)/lager/_lib/register");

type FakeWeb = Awaited<ReturnType<typeof startFakeAwishWeb>>;

async function viewerFor(u: TestUser, orgId: string): Promise<Viewer> {
  const user = { userId: u.id, email: u.email };
  const organization = (await listOrganizationsFor(user)).find((o) => o.id === orgId);
  if (!organization) throw new Error("Saknar medlemskap");
  return { user, organization };
}

let owner: TestUser;
let refiller: TestUser;
let orgId: string;
let mLager: string; // BL-001 (Awish 1001)
let mUndo: string; // BL-002 (Awish 1002)
let mLoose: string; // BL-003 (inte kopplad i Awish)
let mLag: string; // BL-004 (Awish 1004): köp som Awish visar före orderna
let mLagOne: string; // BL-005 (Awish 1005): samma, ett ångrat pack
let mCount: string; // BL-006 (Awish 1006): inventering uppåt innan sändningen gått fram
let centralId: string;
let sourceId: string;
let titleId: string;
let fake: FakeWeb;

const NOW = 1_762_250_000_000;
const EXT: Record<string, string> = {};

const deps = () => ({
  serviceDb: db(),
  push: (org: string, ids: readonly string[], d: object = {}) =>
    pushMachinesToAwish(org, ids, {
      ...d,
      serviceDb: db(),
      makeClient: (o = {}) => createAwishWebClient({ ...o, baseUrl: fake.baseUrl, now: () => NOW }),
      clientOptions: { baseUrl: fake.baseUrl, now: () => NOW },
    }),
});

const locationOf = async (machineId: string) =>
  (
    await one<{ id: string }>(
      db(),
      sql`select id from public.stock_locations where machine_id = ${machineId}::uuid`,
    )
  ).id;

async function level(location: string): Promise<number> {
  const row = await one<{ q: number }>(
    db(),
    sql`select coalesce((select quantity from public.stock_levels
          where organization_id = ${orgId}::uuid and location_id = ${location}::uuid
            and title_id = ${titleId}::uuid), 0)::int as q`,
  );
  return Number(row.q);
}

/** Pack i facket enligt låtsas-Awish. */
const inAwish = (machineId: string) => fake.state.products[EXT[machineId]!]![0]!.currentInventory;

/** Awish läser facken (som synken var femte minut), med det antal Awish visar nu. */
const awishRead = (
  machineId: string,
  units = inAwish(machineId),
  opts: { ordersComplete?: boolean; at?: Date } = {},
) =>
  applyMachineStock(db(), {
    organizationId: orgId,
    dataSourceId: sourceId,
    machineId,
    at: opts.at ?? new Date(),
    // Synken var femte minut läser orderna först (detectGaps); Uppdatera i Fyll på gör det inte.
    ...(opts.ordersComplete ? { detectGaps: true } : {}),
    products: [
      {
        id: `p-${machineId}`,
        machineId: "x",
        channel: "A1",
        goodId: "7",
        goodName: "Surging Sparks",
        currentInventory: units,
        capacity: 20,
      },
    ],
  });

const awishCountsAt = async (machineId: string) =>
  (
    await rows<{ quantity: number }>(
      db(),
      sql`select e.quantity from public.stock_events e
          where e.organization_id = ${orgId}::uuid and e.location_id = ${await locationOf(machineId)}::uuid
            and e.kind = 'count' and e.source = 'awish' order by e.occurred_at, e.seq`,
    )
  ).map((r) => Number(r.quantity));

const logKinds = async (machineId: string) =>
  (
    await rows<{ kind: string }>(
      db(),
      sql`select kind from public.automation_log
          where organization_id = ${orgId}::uuid and machine_id = ${machineId}::uuid
          order by occurred_at, created_at`,
    )
  ).map((r) => r.kind);

const product = (id: number, units: number) => ({
  id,
  goodId: 7,
  goodName: "Surging Sparks",
  status: true,
  currentInventory: units,
  capacity: 20,
  channelName: "A1",
});

beforeAll(async () => {
  owner = await createUser();
  orgId = await createOrg(owner);
  refiller = await createMember(orgId, "refiller");
  const machines = await asUser(owner, (tx) =>
    tx
      .insert(s.machines)
      .values([
        { organizationId: orgId, code: "BL-001", name: "Automat 1", activeFrom: "2026-10-01" },
        { organizationId: orgId, code: "BL-002", name: "Automat 2", activeFrom: "2026-10-01" },
        { organizationId: orgId, code: "BL-003", name: "Automat 3", activeFrom: "2026-10-01" },
        { organizationId: orgId, code: "BL-004", name: "Automat 4", activeFrom: "2026-10-01" },
        { organizationId: orgId, code: "BL-005", name: "Automat 5", activeFrom: "2026-10-01" },
        { organizationId: orgId, code: "BL-006", name: "Automat 6", activeFrom: "2026-10-01" },
      ])
      .returning(),
  );
  mLager = machines.find((m) => m.code === "BL-001")!.id;
  mUndo = machines.find((m) => m.code === "BL-002")!.id;
  mLoose = machines.find((m) => m.code === "BL-003")!.id;
  mLag = machines.find((m) => m.code === "BL-004")!.id;
  mLagOne = machines.find((m) => m.code === "BL-005")!.id;
  EXT[mLag] = "1004";
  EXT[mLagOne] = "1005";
  mCount = machines.find((m) => m.code === "BL-006")!.id;
  EXT[mCount] = "1006";
  EXT[mLager] = "1001";
  EXT[mUndo] = "1002";
  centralId = (
    await one<{ id: string }>(
      db(),
      sql`select id from public.stock_locations where organization_id = ${orgId}::uuid and is_central`,
    )
  ).id;
  const [t] = await asUser(owner, (tx) =>
    tx.insert(s.titles).values({ organizationId: orgId, name: "Surging Sparks" }).returning(),
  );
  titleId = t!.id;

  fake = await startFakeAwishWeb({
    now: () => NOW,
    products: {
      "1001": [product(21, 3)],
      "1002": [product(31, 4)],
      "1004": [product(41, 4)],
      "1005": [product(51, 4)],
      "1006": [product(61, 4)],
    },
  });
  const viewer = await viewerFor(owner, orgId);
  ({ dataSourceId: sourceId } = await saveAwishCredentialsFor(viewer, {
    appId: "app",
    appSecret: "secret",
    appKey: "key",
  }));
  for (const [ext, id] of [
    ["1001", mLager],
    ["1002", mUndo],
    ["1004", mLag],
    ["1005", mLagOne],
    ["1006", mCount],
  ] as const) {
    await db().execute(sql`
      insert into public.source_machines (organization_id, data_source_id, external_id, external_name, machine_id)
      values (${orgId}::uuid, ${sourceId}::uuid, ${ext}, 'Automat', ${id}::uuid)
      on conflict (organization_id, data_source_id, external_id)
      do update set machine_id = ${id}::uuid`);
  }
  await saveAwishWebCredentialsFor(viewer, {
    email: fake.state.email,
    password: fake.state.password,
  });
  await setAwishWebPushFor(viewer, true);

  // 40 pack i lagret. Första läsningen av facken: 3 pack i BL-001 och 4 i BL-002.
  await db().execute(sql`
    insert into public.stock_events (organization_id, location_id, title_id, kind, quantity, note)
    values (${orgId}::uuid, ${centralId}::uuid, ${titleId}::uuid, 'count', 40, 'test')`);
  await awishRead(mLager, 3);
  await awishRead(mUndo, 4);
  await awishRead(mLag, 4);
  await awishRead(mLagOne, 4);
  await awishRead(mCount, 4);
});

afterAll(async () => {
  await fake?.stop();
});

describe("Lager: påfyllningen når Awish", () => {
  const clientId = randomUUID();
  const actor = () => ({ organizationId: orgId, user: { userId: owner.id, email: owner.email } });

  it("sparas, väntar på Awish, och läsningen före sändningen tar inte bort den", async () => {
    const viewer = await viewerFor(owner, orgId);
    const res = await registerRefillFor(viewer, {
      machineId: mLager,
      titleId,
      quantity: 5,
      fromWarehouse: true,
      clientId,
    });
    expect(res).toMatchObject({ previous: 3, onHand: 8, warehouseOnHand: 35 });
    await followup.markAwishMachinesPending(actor(), [mLager], { serviceDb: db() });
    expect(await logKinds(mLager)).toEqual(["awish_push_failed"]);

    // Cron läser Awish innan telefonen hunnit skicka: Awish visar fortfarande 3.
    const read = await awishRead(mLager, 3);
    expect(read).toMatchObject({ counts: 0, heldBack: 1, warehouseOut: 0 });
    expect(await level(await locationOf(mLager))).toBe(8);
    expect(await awishCountsAt(mLager)).toEqual([3]);
  });

  it("samma påfyllning igen (svaret försvann) blir ingen ny lagerhändelse", async () => {
    const viewer = await viewerFor(owner, orgId);
    const again = await registerRefillFor(viewer, {
      machineId: mLager,
      titleId,
      quantity: 5,
      fromWarehouse: true,
      clientId,
    });
    expect(again).toMatchObject({ duplicate: true, onHand: 8, warehouseOnHand: 35 });
    const refills = await one<{ n: number }>(
      db(),
      sql`select count(*)::int as n from public.stock_events
          where organization_id = ${orgId}::uuid and location_id = ${await locationOf(mLager)}::uuid
            and kind = 'refill'`,
    );
    expect(Number(refills.n)).toBe(1);
  });

  it("sändningen ger Awish det nya antalet, och nästa läsning drar inget en gång till", async () => {
    const status = await followup.pushSavedMachines(actor(), [mLager], deps());
    expect(status).toMatchObject({ state: "sent", kind: "sent" });
    expect(inAwish(mLager)).toBe(8);
    expect((await logKinds(mLager)).at(-1)).toBe("awish_push");

    const read = await awishRead(mLager);
    expect(read).toMatchObject({ counts: 0, warehouseOut: 0 });
    expect(await level(await locationOf(mLager))).toBe(8);
    // Vårt lager är draget exakt en gång (40 − 5).
    expect(await level(centralId)).toBe(35);
    // Ingen inventering tillbaka till det gamla antalet (3).
    expect(await awishCountsAt(mLager)).toEqual([3]);
  });

  it("Räkna om till färre än Awish: läsningen skriver inte tillbaka Awishs antal", async () => {
    const viewer = await viewerFor(owner, orgId);
    const res = await registerCountFor(viewer, {
      location: "machine",
      machineId: mLager,
      titleId,
      counted: 6,
    });
    expect(res).toMatchObject({ previous: 8, onHand: 6 });
    const lines = await followup.recordCountForAwish(
      actor(),
      { machineId: mLager, titleId, previous: res.previous, counted: 6 },
      { serviceDb: db() },
    );
    expect(followup.undoAwishText(lines)).toBe(
      "Awish visar fortfarande 8 Surging Sparks i BL-001 – rätta facket i Awish.",
    );
    // Sändningen kan inte sänka facket: Awish har kvar 8.
    await followup.pushSavedMachines(actor(), [mLager], deps());
    expect(inAwish(mLager)).toBe(8);

    const read = await awishRead(mLager);
    expect(read).toMatchObject({ warehouseOut: 0 });
    expect(await level(await locationOf(mLager))).toBe(6);
    expect(await level(centralId)).toBe(35);
  });
});

describe("Fyll på: Klar, Ångra och nästa läsning", () => {
  it("vårt lager är som före påfyllningen, och automaten visar inte de ångrade packen", async () => {
    const loc = await locationOf(mUndo);
    const warehouseBefore = await level(centralId);
    const machineBefore = await level(loc);
    expect(machineBefore).toBe(4);

    const viewer = await viewerFor(refiller, orgId);
    const clientId = randomUUID();
    const saved = await syncRefillsFor(viewer, [
      {
        clientId,
        machineId: mUndo,
        titleId,
        quantity: 6,
        fromWarehouse: true,
        fromLocationId: centralId,
        occurredAt: new Date().toISOString(),
      },
    ]);
    expect(saved.savedMachineIds).toEqual([mUndo]);
    const actor = { organizationId: orgId, user: viewer.user };
    await followup.markAwishMachinesPending(actor, [mUndo], { serviceDb: db() });
    expect(await followup.pushSavedMachines(actor, [mUndo], deps())).toMatchObject({
      state: "sent",
    });
    expect(inAwish(mUndo)).toBe(10);
    expect(await level(centralId)).toBe(warehouseBefore - 6);

    // Ångra.
    const before = await followup.undoableSubmissions(orgId, [clientId], { serviceDb: db() });
    expect(before).toEqual([{ machineId: mUndo, titleId, units: 6 }]);
    const undone = await undoRefillItems(viewer.user, orgId, [clientId]);
    expect(undone).toEqual({ ok: true, packs: 6 });
    const lines = await followup.recordUndoForAwish(actor, before, { serviceDb: db() });
    expect(followup.undoAwishText(lines)).toBe(
      "Awish visar fortfarande 10 Surging Sparks i BL-002 – rätta facket i Awish.",
    );
    expect(await level(centralId)).toBe(warehouseBefore);

    // Refillern ser ångringen som väntar (Fyll på).
    const pending = await asUser(refiller, (tx) =>
      rows<{ machine_id: string; units: number }>(
        tx,
        sql`select machine_id::text as machine_id, units from public.awish_undo_pending(${orgId}::uuid)`,
      ),
    );
    expect(pending.filter((p) => p.machine_id === mUndo)).toEqual([
      { machine_id: mUndo, units: 6 },
    ]);

    // Nästa läsning: Awish visar fortfarande 10.
    const read = await awishRead(mUndo);
    expect(read).toMatchObject({ warehouseOut: 0, counts: 0 });
    expect(await level(centralId)).toBe(warehouseBefore);
    expect(await level(loc)).toBe(machineBefore);
    expect(await awishCountsAt(mUndo)).toEqual([4]);

    // Ägaren rättar facket i Awish: ångringen slutar vänta, läsningen gäller som vanligt.
    fake.state.products["1002"]![0]!.currentInventory = 4;
    await awishRead(mUndo, 4, { ordersComplete: true });
    expect(await level(centralId)).toBe(warehouseBefore);
    expect(await level(loc)).toBe(4);
    expect((await logKinds(mUndo)).filter((k) => k.startsWith("awish_undo"))).toEqual([
      "awish_undo",
      "awish_undo_cleared",
    ]);
  });
});

describe("Automat som inte är kopplad i Awish", () => {
  it("beskedet är manual och automation_log sparar det", async () => {
    const viewer = await viewerFor(owner, orgId);
    await registerRefillFor(viewer, {
      machineId: mLoose,
      titleId,
      quantity: 2,
      fromWarehouse: false,
      clientId: randomUUID(),
    });
    const actor = { organizationId: orgId, user: viewer.user };
    // Aldrig läst från Awish: väntar inte (ingen rad "Awish fick inte antalen").
    await followup.markAwishMachinesPending(actor, [mLoose], { serviceDb: db() });
    expect(await logKinds(mLoose)).toEqual([]);
    const status = await followup.pushSavedMachines(actor, [mLoose], deps());
    expect(status).toMatchObject({
      state: "manual",
      kind: "manual",
      manualMachineIds: [mLoose],
      message: "Sparat i Binderlab. Awish uppdateras inte automatiskt – säg till ägaren.",
    });
    // Sparat som "Awish uppdateras inte automatiskt", och automaten väntar inte (inget nytt
    // försök som aldrig kan lyckas).
    const kinds = await logKinds(mLoose);
    expect(kinds).toContain("awish_push_manual");
    expect(kinds.filter((k) => k.startsWith("awish_push_")).at(-1)).not.toBe("awish_push_failed");
  });
});

/**
 * Klar och Ångra i automaten, Awish har fått antalet: Awish visar `units` pack för mycket.
 * Svarar vårt lager före påfyllningen.
 */
async function refillPushUndo(machineId: string, units: number): Promise<number> {
  const viewer = await viewerFor(refiller, orgId);
  const actor = { organizationId: orgId, user: viewer.user };
  const warehouseBefore = await level(centralId);
  const clientId = randomUUID();
  await syncRefillsFor(viewer, [
    {
      clientId,
      machineId,
      titleId,
      quantity: units,
      fromWarehouse: true,
      fromLocationId: centralId,
      occurredAt: new Date().toISOString(),
    },
  ]);
  await followup.markAwishMachinesPending(actor, [machineId], { serviceDb: db() });
  await followup.pushSavedMachines(actor, [machineId], deps());
  const before = await followup.undoableSubmissions(orgId, [clientId], { serviceDb: db() });
  expect(await undoRefillItems(viewer.user, orgId, [clientId])).toMatchObject({ ok: true });
  await followup.recordUndoForAwish(actor, before, { serviceDb: db() });
  return warehouseBefore;
}

/** Ett köp i automaten: Awish visar det direkt, ordern (−1 pack) kommer in senare. */
async function saleSeenByAwishFirst(machineId: string): Promise<Date> {
  fake.state.products[EXT[machineId]!]![0]!.currentInventory -= 1;
  const at = new Date();
  await new Promise((r) => setTimeout(r, 5));
  return at;
}

async function lateOrder(machineId: string, at: Date): Promise<void> {
  // Samma verkan på saldot som orderns försäljningshändelse (−1, vid köptiden).
  await db().execute(sql`
    insert into public.stock_events (organization_id, location_id, title_id, kind, quantity, occurred_at, note)
    values (${orgId}::uuid, ${await locationOf(machineId)}::uuid, ${titleId}::uuid, 'adjustment', -1,
            ${at.toISOString()}::timestamptz, 'köp (test)')`);
}

describe("Ångrat pack och ett köp som Awish visar före orderna", () => {
  it("Uppdatera före ordern krymper inte ångringen: inget dubbelt uttag, rätt saldo", async () => {
    const loc = await locationOf(mLag);
    const warehouseBefore = await refillPushUndo(mLag, 6);
    expect(inAwish(mLag)).toBe(10);
    expect(await level(loc)).toBe(4);

    // Ett köp: Awish visar 9 direkt. Uppdatera i Fyll på läser facken innan ordern kommit in.
    const soldAt = await saleSeenByAwishFirst(mLag);
    await awishRead(mLag);
    await lateOrder(mLag, soldAt);
    expect(await level(loc)).toBe(3);

    // Synken var femte minut (orderna lästa): Awish visar fortfarande 9 (6 för många).
    const read = await awishRead(mLag, inAwish(mLag), { ordersComplete: true });
    expect(read).toMatchObject({ warehouseOut: 0 });
    expect(await level(centralId)).toBe(warehouseBefore);
    expect(await level(loc)).toBe(3);
  });

  it("ett ångrat pack och ett köp före ordern: ångringen stängs inte av Uppdatera", async () => {
    const loc = await locationOf(mLagOne);
    const warehouseBefore = await refillPushUndo(mLagOne, 1);
    expect(inAwish(mLagOne)).toBe(5);

    const soldAt = await saleSeenByAwishFirst(mLagOne);
    await awishRead(mLagOne);
    await lateOrder(mLagOne, soldAt);
    expect(await level(loc)).toBe(3);

    const read = await awishRead(mLagOne, inAwish(mLagOne), { ordersComplete: true });
    expect(read).toMatchObject({ warehouseOut: 0 });
    expect(await level(centralId)).toBe(warehouseBefore);
    expect(await level(loc)).toBe(3);
    // Awish visar fortfarande ett pack för mycket: ångringen väntar.
    expect((await logKinds(mLagOne)).filter((k) => k.startsWith("awish_undo"))).toEqual([
      "awish_undo",
    ]);
  });

  it("utan lästa order stängs en gammal ångring ändå (orderna har felat länge)", async () => {
    // Ägaren rättar facket i Awish (3 = saldot). Uppdatera nu: titeln väntar på synken.
    fake.state.products["1005"]![0]!.currentInventory = 3;
    await awishRead(mLagOne);
    expect((await logKinds(mLagOne)).filter((k) => k.startsWith("awish_undo"))).toEqual([
      "awish_undo",
    ]);
    // Två timmar senare, orderna går fortfarande inte att läsa: ångringen stängs.
    await awishRead(mLagOne, 3, { at: new Date(Date.now() + 2 * 3600_000) });
    expect((await logKinds(mLagOne)).filter((k) => k.startsWith("awish_undo"))).toEqual([
      "awish_undo",
      "awish_undo_cleared",
    ]);
  });
});

describe("Inventering uppåt i en Awish-automat", () => {
  it("en läsning innan sändningen gått fram skriver inte tillbaka Awishs lägre antal", async () => {
    const loc = await locationOf(mCount);
    const viewer = await viewerFor(owner, orgId);
    const actor = { organizationId: orgId, user: viewer.user };
    // Räknat 9 i automaten, Awish visar 4. Sparat, väntar på Awish.
    await registerCountFor(viewer, {
      location: "machine",
      machineId: mCount,
      titleId,
      counted: 9,
    });
    await followup.markAwishMachinesPending(actor, [mCount], { serviceDb: db() });
    // Synken läser facken innan sändningen hunnit fram (telefonen tappade nätet).
    const read = await awishRead(mCount, 4, { ordersComplete: true });
    expect(read).toMatchObject({ warehouseOut: 0 });
    expect(await level(loc)).toBe(9);
    // Det automatiska försöket skickar 9 till Awish.
    await followup.pushSavedMachines(actor, [mCount], deps());
    expect(inAwish(mCount)).toBe(9);
    await awishRead(mCount, 9, { ordersComplete: true });
    expect(await level(loc)).toBe(9);
  });
});
