/**
 * Fackvakt för Vndy (20270107000000_fack_vakt.sql) mot testdatabasen och låtsas-Vndy
 * (src/server/vndy/testing/fake-vndy.ts). Inga anrop till riktiga Vndy.
 *
 * - Kapacitet per fack: påfyllaren sparar kapaciteten, Fyll på visar "Fullt" och förslaget
 *   (summan över titelns fack, okänd om något fack saknar kapacitet). Awish ändras inte.
 * - Räknestatus: NEEDS_REFUND gör facket "Behöver räknas" (en gång), en inventering gör det
 *   "Räknat" (eller "Uppskattat"), och Att göra får raden "Räkna fack …".
 * - Historik per fack: ny vara, nytt pris och dolt fack (utanför Binderlab), vår sändning
 *   (Binderlab, med sändningens id), inga rader för vanliga köp, en rad men inget larm när
 *   facket nollas.
 * - Prisvakten (20270107000100_prisvakt.sql): ett fack under inköpspriset ger ett larm och en
 *   punkt i Att göra, "OK, avsiktligt" tystar det, ny vara eller nytt pris larmar igen.
 *   Påfyllaren ser inte larmet, läsaren ser det utan belopp.
 * - RLS: historiken och godkännandena bara för ägare och admin, påfyllaren ser inga kronor.
 */

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as s from "../../src/db/schema";
import { listOrganizationsFor } from "../../src/server/access";
import type { Viewer } from "../../src/server/data/core/loaders";
import { createVndyClient } from "../../src/server/vndy/client";
import { saveVndyTokenFor, testVndyConnectionFor } from "../../src/server/vndy/manage";
import { pushStockToVndy } from "../../src/server/vndy/push";
import { pollVndySource } from "../../src/server/vndy/sync";
import { loadVndyToCountFor, saveVndyLaneSettingsFor } from "../../src/server/vndy/lane-settings";
import { loadVndyLanesFor } from "../../src/server/vndy/lanes-view";
import { acceptVndyLanePriceFor } from "../../src/server/vndy/price-ack";
import { loadRankedTodoStateFor } from "../../src/server/data/todos";
import { startFakeVndy, type FakeVndy } from "../../src/server/vndy/testing/fake-vndy";
import { registerCountFor } from "../../src/app/(app)/lager/_lib/register";
import { loadFillDataFor } from "../../src/app/fyll-pa/_lib/data";
import { raiseSystemAlert } from "../../src/server/monitoring/system-alerts";
import { writeVndyMachineState } from "../../src/server/vndy/source";

import {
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

vi.mock("server-only", () => ({}));

const TOKEN = `vndy_${"f4Ck".repeat(10)}k9Zq`;
const VM = "vm_fack";

async function viewerFor(u: TestUser, orgId: string): Promise<Viewer> {
  const user = { userId: u.id, email: u.email };
  const organization = (await listOrganizationsFor(user)).find((o) => o.id === orgId);
  if (!organization) throw new Error("Saknar medlemskap");
  return { user, organization };
}

const sec = (d: Date) => Math.floor(d.getTime() / 1000);

let fake: FakeVndy;
let owner: TestUser;
let refiller: TestUser;
let viewer: TestUser;
let orgId: string;
let machineId: string;
let titleA: string;
let titleB: string;
let sourceId: string;

const connect = (t: string) => createVndyClient(t, { baseUrl: fake.baseUrl, timeoutMs: 5_000 });
const poll = () => pollVndySource({ db: db(), connect, env: {} }, sourceId, { force: true });
const slot = (n: number) => fake.slots.get(VM)!.find((x) => x.slotNo === n)!;

async function events() {
  return rows<{
    slot_no: number;
    kind: string;
    source: string;
    push_id: string | null;
    trade_no: string | null;
    old_price_ore: number | null;
    new_price_ore: number | null;
    new_quantity: number | null;
  }>(
    db(),
    sql`select slot_no, kind, source, push_id::text as push_id, trade_no,
               old_price_ore::int as old_price_ore, new_price_ore::int as new_price_ore,
               new_quantity
        from public.vndy_lane_events where organization_id = ${orgId}::uuid
        order by created_at, slot_no`,
  );
}

async function settings() {
  return rows<{
    slot_no: number;
    capacity: number | null;
    count_status: string | null;
    count_reason: string | null;
  }>(
    db(),
    sql`select slot_no, capacity, count_status, count_reason from public.vndy_lane_settings
        where organization_id = ${orgId}::uuid order by slot_no`,
  );
}

async function fillOf(titleId: string) {
  const r = await one<{ fill: { title_id: string; capacity: number; units: number }[] }>(
    db(),
    sql`select awish_fill as fill from public.stock_locations
        where organization_id = ${orgId}::uuid and machine_id = ${machineId}::uuid`,
  );
  return r.fill.find((f) => f.title_id === titleId);
}

beforeAll(async () => {
  fake = await startFakeVndy(TOKEN);
  owner = await createUser();
  orgId = await createOrg(owner);
  await asPostgres((tx) =>
    tx.execute(
      sql`update public.organizations set timezone = 'Europe/Stockholm' where id = ${orgId}::uuid`,
    ),
  );
  const [machine] = await asUser(owner, (tx) =>
    tx
      .insert(s.machines)
      .values({
        organizationId: orgId,
        code: "BL-007",
        name: "Testbutiken",
        activeFrom: "2026-01-01",
      })
      .returning(),
  );
  machineId = machine!.id;
  const [a, b] = await asUser(owner, (tx) =>
    tx
      .insert(s.titles)
      .values([
        { organizationId: orgId, name: "Vara A" },
        { organizationId: orgId, name: "Vara B" },
      ])
      .returning(),
  );
  titleA = a!.id;
  titleB = b!.id;
  refiller = await createMember(orgId, "refiller");
  viewer = await createMember(orgId, "viewer");
  fake.machines.push({ id: VM, vmNumber: "2001" });
  fake.slots.set(VM, [
    { slotNo: 51, quantity: 5, productId: "p_a", name: "Vara A", price: 7900 },
    { slotNo: 52, quantity: 3, productId: "p_a", name: "Vara A", price: 7900 },
    { slotNo: 53, quantity: 2, productId: "p_b", name: "Vara B", price: 12900 },
  ]);
  fake.transactions.set(VM, []);
  ({ dataSourceId: sourceId } = await saveVndyTokenFor(
    await viewerFor(owner, orgId),
    { token: TOKEN },
    { serviceDb: db() },
  ));
  await testVndyConnectionFor(await viewerFor(owner, orgId), { serviceDb: db(), connect });
  await asUser(owner, (tx) =>
    tx.execute(sql`select public.vndy_link_machine(${orgId}::uuid, ${VM}, ${machineId}::uuid)`),
  );
  const first = await poll();
  expect(first.ok).toBe(true);
});

afterAll(async () => {
  await fake.close();
});

describe("kapacitet per fack", () => {
  it("utan kapacitet: okänd (0) i Fyll på, som förut", async () => {
    expect((await fillOf(titleA))?.capacity).toBe(0);
    // Första läsningen: ingen historik (inget att jämföra med).
    expect(await events()).toEqual([]);
  });

  it("påfyllaren sparar kapaciteten: summan per titel direkt, okänd om ett fack saknar den", async () => {
    const r = await saveVndyLaneSettingsFor(
      await viewerFor(refiller, orgId),
      {
        machineId,
        lanes: [
          { slotNo: 51, capacity: 8 },
          { slotNo: 52, capacity: 6 },
        ],
      },
      { serviceDb: db() },
    );
    expect(r.saved).toBe(2);
    expect(await fillOf(titleA)).toMatchObject({ capacity: 14, units: 8 });
    expect((await fillOf(titleB))?.capacity).toBe(0);

    // Läsaren får inte ändra.
    await expect(
      saveVndyLaneSettingsFor(
        await viewerFor(viewer, orgId),
        { machineId, lanes: [{ slotNo: 53, capacity: 2 }] },
        { serviceDb: db() },
      ),
    ).rejects.toThrow();
    // Ogiltig kapacitet.
    await expect(
      saveVndyLaneSettingsFor(
        await viewerFor(owner, orgId),
        { machineId, lanes: [{ slotNo: 53, capacity: 1000 }] },
        { serviceDb: db() },
      ),
    ).rejects.toThrow(/1–999/);
  });

  it("Fyll på: ta med N st, och Fullt när facket är fullt (även efter nästa läsning)", async () => {
    await saveVndyLaneSettingsFor(
      await viewerFor(owner, orgId),
      { machineId, lanes: [{ slotNo: 53, capacity: 2 }] },
      { serviceDb: db() },
    );
    await poll();
    expect((await fillOf(titleA))?.capacity).toBe(14);
    const data = await loadFillDataFor(await viewerFor(refiller, orgId));
    const m = data.machines.find((x) => x.id === machineId)!;
    const a = m.rows.find((r) => r.titleId === titleA)!;
    const b = m.rows.find((r) => r.titleId === titleB)!;
    expect(a).toMatchObject({ capacity: 14, now: 8 });
    expect(b).toMatchObject({ capacity: 2, now: 2, suggested: 0, status: null });
    // Påfyllaren ser inga kronor i Fyll på.
    const keys = new Set<string>();
    const walk = (v: unknown) => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === "object") {
        for (const [k, x] of Object.entries(v)) {
          keys.add(k);
          walk(x);
        }
      }
    };
    walk(data);
    expect([...keys].filter((k) => /_ore$|Ore$|price|cost/i.test(k))).toEqual([]);
  });
});

describe("räknestatus per fack", () => {
  it("NEEDS_REFUND: facket behöver räknas, en rad i historiken och i Att göra", async () => {
    const t = sec(new Date()) - 30;
    fake.transactions.get(VM)!.push({
      tradeNo: "q_nr",
      status: "NEEDS_REFUND",
      createdAt: t,
      totalAmount: 7900,
      items: [{ slotNo: 52, productId: "p_a", name: "Vara A", price: 7900 }],
    });
    await poll();
    expect((await settings()).find((x) => x.slot_no === 52)).toMatchObject({
      count_status: "behover_raknas",
      count_reason: "needs_refund",
    });
    expect((await events()).filter((e) => e.kind === "kop_avbrutet")).toEqual([
      expect.objectContaining({ slot_no: 52, source: "kop", trade_no: "q_nr" }),
    ]);
    expect(await loadVndyToCountFor(await viewerFor(refiller, orgId))).toEqual([
      { machineId, code: "BL-007", slotNos: [52] },
    ]);
    // Läsaren har ingen Att göra-rad.
    expect(await loadVndyToCountFor(await viewerFor(viewer, orgId))).toEqual([]);
    // Fyll på: märket på titelns rad.
    const data = await loadFillDataFor(await viewerFor(refiller, orgId));
    const row = data.machines
      .find((x) => x.id === machineId)!
      .rows.find((r) => r.titleId === titleA)!;
    expect(row).toMatchObject({ countStatus: "behover_raknas", toCountSlots: [52] });
  });

  it("en inventering gör facken räknade, och samma köp igen markerar dem inte om", async () => {
    await registerCountFor(await viewerFor(refiller, orgId), {
      location: "machine",
      machineId,
      titleId: titleA,
      counted: 8,
    });
    expect(
      (await settings())
        .filter((x) => x.slot_no === 51 || x.slot_no === 52)
        .map((x) => x.count_status),
    ).toEqual(["raknat", "raknat"]);
    expect(await loadVndyToCountFor(await viewerFor(refiller, orgId))).toEqual([]);
    await poll();
    expect((await settings()).find((x) => x.slot_no === 52)?.count_status).toBe("raknat");
    expect((await events()).filter((e) => e.kind === "kop_avbrutet")).toHaveLength(1);
  });

  it("ett gammalt NEEDS_REFUND (första läsningen, hela historiken) markerar inget fack", async () => {
    const old = sec(new Date()) - 5 * 86_400;
    fake.transactions.get(VM)!.push({
      tradeNo: "q_nr_old",
      status: "NEEDS_REFUND",
      createdAt: old,
      totalAmount: 12900,
      items: [{ slotNo: 53, productId: "p_b", name: "Vara B", price: 12900 }],
    });
    // Som när automaten läses första gången: hela historiken läses om.
    await writeVndyMachineState(db(), sourceId, VM, { txWatermark: null, txResume: null });
    await poll();
    expect((await settings()).find((x) => x.slot_no === 53)?.count_status ?? null).not.toBe(
      "behover_raknas",
    );
    expect(await loadVndyToCountFor(await viewerFor(owner, orgId))).toEqual([]);
    // Historiken har köpet, med köpets tid (inte läsningens).
    const row = await one<{ read_at: Date; n: number }>(
      db(),
      sql`select max(read_at) as read_at, count(*)::int as n from public.vndy_lane_events
          where organization_id = ${orgId}::uuid and trade_no = 'q_nr_old'`,
    );
    expect(row.n).toBe(1);
    expect(sec(new Date(row.read_at))).toBe(old);
  });

  it("ett NEEDS_REFUND från före fackets senaste räkning markerar inte om facket", async () => {
    // Köpet skedde före inventeringen ovan men läses först nu.
    const countedAt = await one<{ at: Date }>(
      db(),
      sql`select count_status_at as at from public.vndy_lane_settings
          where organization_id = ${orgId}::uuid and machine_id = ${machineId}::uuid
            and slot_no = 51`,
    );
    fake.transactions.get(VM)!.push({
      tradeNo: "q_nr_before",
      status: "NEEDS_REFUND",
      createdAt: sec(new Date(countedAt.at)) - 60,
      totalAmount: 7900,
      items: [{ slotNo: 51, productId: "p_a", name: "Vara A", price: 7900 }],
    });
    await poll();
    expect((await settings()).find((x) => x.slot_no === 51)?.count_status).toBe("raknat");
    expect(await loadVndyToCountFor(await viewerFor(refiller, orgId))).toEqual([]);
  });

  it("ett uppskattat antal ger 'uppskattat'; Awish-automater ändras inte", async () => {
    await registerCountFor(await viewerFor(owner, orgId), {
      location: "machine",
      machineId,
      titleId: titleB,
      counted: 2,
      estimate: true,
    });
    expect((await settings()).find((x) => x.slot_no === 53)).toMatchObject({
      count_status: "uppskattat",
      count_reason: "inventering",
    });
    // En annan automat utan Vndy-fack: inventeringen ger inga rader.
    const [other] = await asUser(owner, (tx) =>
      tx
        .insert(s.machines)
        .values({ organizationId: orgId, code: "BL-008", name: "Awish", activeFrom: "2026-01-01" })
        .returning(),
    );
    await registerCountFor(await viewerFor(owner, orgId), {
      location: "machine",
      machineId: other!.id,
      titleId: titleA,
      counted: 3,
    });
    const n = await one<{ n: number }>(
      db(),
      sql`select count(*)::int as n from public.vndy_lane_settings
          where organization_id = ${orgId}::uuid and machine_id = ${other!.id}::uuid`,
    );
    expect(n.n).toBe(0);
  });
});

describe("historik per fack", () => {
  it("ny vara, nytt pris och dolt fack: utanför Binderlab", async () => {
    const before = (await events()).length;
    Object.assign(slot(53), { productId: "p_top", name: "Toploader", price: 2900 });
    slot(51).price = 8900;
    slot(52).hidden = true;
    await poll();
    const now = (await events()).slice(before);
    expect(now.map((e) => [e.slot_no, e.kind, e.source])).toEqual([
      [51, "pris", "utanfor"],
      [52, "dold", "utanfor"],
      [53, "vara", "utanfor"],
    ]);
    expect(now[0]).toMatchObject({ old_price_ore: 7900, new_price_ore: 8900 });
    expect(now[2]).toMatchObject({ old_price_ore: 12900, new_price_ore: 2900 });
    slot(52).hidden = false;
    Object.assign(slot(53), { productId: "p_b", name: "Vara B", price: 12900 });
    await poll();
  });

  it("vanliga köp ger ingen rad", async () => {
    const before = (await events()).length;
    const t = sec(new Date()) - 5;
    fake.transactions.get(VM)!.push({
      tradeNo: "q_sale",
      status: "DISPENSED",
      createdAt: t,
      completedAt: t + 2,
      totalAmount: 8900,
      items: [{ slotNo: 51, productId: "p_a", name: "Vara A", price: 8900 }],
    });
    slot(51).quantity = (slot(51).quantity ?? 0) - 1;
    await poll();
    expect((await events()).slice(before)).toEqual([]);
  });

  it("vår sändning: en rad från Binderlab med sändningens id", async () => {
    const before = (await events()).length;
    const location = await one<{ id: string }>(
      db(),
      sql`select id::text as id from public.stock_locations where machine_id = ${machineId}::uuid`,
    );
    await asUser(owner, (tx) =>
      tx.insert(s.stockEvents).values({
        organizationId: orgId,
        locationId: location.id,
        titleId: titleA,
        kind: "refill",
        quantity: 4,
        performedBy: owner.id,
      }),
    );
    const r = await pushStockToVndy(orgId, [machineId], { serviceDb: db(), connect, env: {} });
    expect(r.machines[0]?.status).toBe("pushed");
    await poll();
    const push = await one<{ id: string }>(
      db(),
      sql`select id::text as id from public.vndy_pushes
          where organization_id = ${orgId}::uuid and status = 'ok'
          order by created_at desc limit 1`,
    );
    const now = (await events()).slice(before);
    expect(now.length).toBeGreaterThan(0);
    expect(now.every((e) => e.kind === "antal" && e.source === "binderlab")).toBe(true);
    expect(now.every((e) => e.push_id === push.id)).toBe(true);
    // Samma sändning räknas aldrig två gånger.
    await poll();
    expect((await events()).length).toBe(before + now.length);
  });

  it("en läsning medan en sändning pågår sparar inga fack och ingen historik", async () => {
    const before = (await events()).length;
    const lane51 = () =>
      one<{ quantity: number }>(
        db(),
        sql`select l.quantity from public.vndy_lanes l
            join public.source_machines sm
              on sm.organization_id = l.organization_id and sm.id = l.source_machine_id
            where l.organization_id = ${orgId}::uuid and sm.machine_id = ${machineId}::uuid
              and l.slot_no = 51`,
      ).then((r) => r.quantity);
    const was = await lane51();
    await asPostgres((tx) =>
      tx.execute(
        sql`insert into private.vndy_push_locks (organization_id, machine_id, holder, locked_until)
            values (${orgId}::uuid, ${machineId}::uuid, gen_random_uuid(),
                    clock_timestamp() + interval '1 minute')`,
      ),
    );
    slot(51).quantity = (slot(51).quantity ?? 0) + 5;
    try {
      await poll();
      expect(await lane51()).toBe(was);
      expect((await events()).length).toBe(before);
    } finally {
      slot(51).quantity = (slot(51).quantity ?? 0) - 5;
      await asPostgres((tx) =>
        tx.execute(
          sql`delete from private.vndy_push_locks
              where organization_id = ${orgId}::uuid and machine_id = ${machineId}::uuid`,
        ),
      );
    }
    await poll();
    expect((await events()).length).toBe(before);
  });

  it("nollat i Vndy: en rad utanför Binderlab, inget larm och inget att räkna", async () => {
    // Påfyllt i Vndy (utanför Binderlab) till 9 pack.
    slot(53).quantity = 9;
    await poll();
    const before = (await events()).length;
    const alertsBefore = await one<{ n: number }>(
      db(),
      sql`select count(*)::int as n from public.alerts where organization_id = ${orgId}::uuid`,
    );
    slot(53).quantity = 0;
    await poll();
    slot(53).quantity = 9;
    await poll();
    const now = (await events()).slice(before);
    expect(now.map((e) => [e.slot_no, e.kind, e.source, e.new_quantity])).toEqual([
      [53, "antal", "utanfor", 0],
      [53, "antal", "utanfor", 9],
    ]);
    const alertsAfter = await one<{ n: number }>(
      db(),
      sql`select count(*)::int as n from public.alerts where organization_id = ${orgId}::uuid`,
    );
    expect(alertsAfter.n).toBe(alertsBefore.n);
    expect(await loadVndyToCountFor(await viewerFor(owner, orgId))).toEqual([]);
  });

  it("automatens sida: historiken med priser för ägaren, inget för påfyllaren", async () => {
    const own = await loadVndyLanesFor({ userId: owner.id, email: owner.email }, orgId, machineId);
    expect(own?.showPrices).toBe(true);
    expect(own?.history.length).toBeGreaterThan(0);
    expect(own?.lanes.find((l) => l.slotNo === 51)).toMatchObject({ priceOre: 8900, capacity: 8 });
    const ref = await loadVndyLanesFor(
      { userId: refiller.id, email: refiller.email },
      orgId,
      machineId,
    );
    expect(ref?.showPrices).toBe(false);
    expect(ref?.canEdit).toBe(true);
    expect(ref?.history).toEqual([]);
    expect(ref?.lanes.map((l) => l.slotNo)).toEqual([51, 52, 53]);
    expect(JSON.stringify(ref)).not.toMatch(/priceOre|_ore|"pris/i);
    const view = await loadVndyLanesFor(
      { userId: viewer.id, email: viewer.email },
      orgId,
      machineId,
    );
    expect(view?.canEdit).toBe(false);
    expect(JSON.stringify(view)).not.toMatch(/priceOre|_ore|"pris/i);
  });
});

describe("prisvakt", () => {
  const key = () => `price_guard:${machineId}:53`;
  const openGuard = () =>
    rows<{ incident_key: string; severity: string; alert_group: string; title: string }>(
      db(),
      sql`select incident_key, severity::text as severity, alert_group, title
          from public.alerts
          where organization_id = ${orgId}::uuid and kind = 'price_guard' and status = 'open'
          order by incident_key`,
    );

  it("ett fack under inköpspriset: larm och en punkt i Att göra, utan belopp i rubriken", async () => {
    // Vara B kostar 600 kr, facket säljer för 129 kr.
    await asUser(owner, (tx) =>
      tx.insert(s.purchasePrices).values({
        organizationId: orgId,
        titleId: titleB,
        unitCostOre: 60000,
        validFrom: "2026-01-01",
      }),
    );
    await poll();
    expect(await openGuard()).toEqual([
      {
        incident_key: key(),
        severity: "critical",
        alert_group: "system",
        title: "Fack 53 i BL-007: priset i Vndy avviker – kontrollera",
      },
    ]);
    // Samma läge vid nästa läsning: samma larm, inget nytt.
    await poll();
    expect(await openGuard()).toHaveLength(1);
    const todos = await loadRankedTodoStateFor(await viewerFor(owner, orgId));
    const item = todos.items.find((t) => t.key === `alert:${key()}`);
    expect(item).toMatchObject({
      title: "Fack 53 i BL-007: priset i Vndy avviker – kontrollera",
      link: `/automater/${machineId}?vy=lager#fack-53`,
    });
    // Automatens sida: märket med inköpspriset, bara för ägaren.
    const own = await loadVndyLanesFor({ userId: owner.id, email: owner.email }, orgId, machineId);
    expect(own?.lanes.find((l) => l.slotNo === 53)).toMatchObject({
      productId: "p_b",
      priceOre: 12900,
      priceFlag: { rule: "under_inkop", severity: "critical", unitCostOre: 60000 },
      priceAcked: false,
    });
  });

  it("påfyllaren ser inte larmet, läsaren ser det utan belopp", async () => {
    const seen = (u: TestUser) =>
      asUser(u, (tx) =>
        rows<{ title: string; message: string; evidence: unknown }>(
          tx,
          sql`select title, message, evidence from public.alerts
              where organization_id = ${orgId}::uuid and kind = 'price_guard'`,
        ),
      );
    expect(await seen(refiller)).toEqual([]);
    const forViewer = await seen(viewer);
    expect(forViewer.length).toBeGreaterThan(0);
    expect(JSON.stringify(forViewer)).not.toMatch(/\bkr\b|600|129|60000|12900/);
    // Läsaren får bara veta att priset avviker, inte att det är under inköpspriset.
    expect(JSON.stringify(forViewer)).not.toMatch(/inköp|kostar/i);
    const ref = await loadVndyLanesFor(
      { userId: refiller.id, email: refiller.email },
      orgId,
      machineId,
    );
    expect(JSON.stringify(ref)).not.toMatch(/priceFlag|priceAcked|productId|unitCost/);
  });

  it("OK, avsiktligt stänger larmet; ny vara eller nytt pris larmar igen", async () => {
    // Påfyllaren och läsaren får inte godkänna.
    for (const u of [refiller, viewer]) {
      await expect(
        acceptVndyLanePriceFor(
          await viewerFor(u, orgId),
          { machineId, slotNo: 53, productId: "p_b", priceOre: 12900 },
          { serviceDb: db() },
        ),
      ).rejects.toThrow();
    }
    // Ett pris som inte längre stämmer godkänns inte.
    await expect(
      acceptVndyLanePriceFor(
        await viewerFor(owner, orgId),
        { machineId, slotNo: 53, productId: "p_b", priceOre: 100 },
        { serviceDb: db() },
      ),
    ).rejects.toThrow(/ändrats/);
    await acceptVndyLanePriceFor(
      await viewerFor(owner, orgId),
      { machineId, slotNo: 53, productId: "p_b", priceOre: 12900, note: "Kampanj" },
      { serviceDb: db() },
    );
    expect(await openGuard()).toEqual([]);
    await poll();
    expect(await openGuard()).toEqual([]);
    const own = await loadVndyLanesFor({ userId: owner.id, email: owner.email }, orgId, machineId);
    expect(own?.lanes.find((l) => l.slotNo === 53)).toMatchObject({
      priceFlag: null,
      priceAcked: true,
    });

    // Nytt pris: larmar igen (ett nytt larm).
    slot(53).price = 9900;
    await poll();
    expect((await openGuard()).map((a) => a.incident_key)).toEqual([key()]);
    // Priset rättas: larmet stängs.
    slot(53).price = 79900;
    await poll();
    expect(await openGuard()).toEqual([]);
    // Ny vara i facket (samma titel, annan vara i Vndy) med det godkända priset: larmar.
    Object.assign(slot(53), { productId: "p_b2", name: "Vara B", price: 12900 });
    await poll();
    const mapped = await one<{ title_id: string | null }>(
      db(),
      sql`select title_id::text as title_id from public.vndy_products
          where organization_id = ${orgId}::uuid and product_id = 'p_b2'`,
    );
    expect(mapped.title_id).toBe(titleB);
    expect((await openGuard()).map((a) => a.incident_key)).toEqual([key()]);
    // Tillbaka till ordinarie vara och ett riktigt pris: inget larm.
    Object.assign(slot(53), { productId: "p_b", name: "Vara B", price: 79900 });
    await poll();
    expect(await openGuard()).toEqual([]);
  });

  it("ett nollat fack ändrar inte prisvakten", async () => {
    slot(53).price = 12900;
    await poll();
    // Godkänt pris och vara igen: inget larm, även när facket nollas och fylls på.
    expect(await openGuard()).toEqual([]);
    slot(53).quantity = 0;
    await poll();
    slot(53).quantity = 9;
    await poll();
    expect(await openGuard()).toEqual([]);
    // Utan godkännandet larmar facket (antalet spelar ingen roll).
    slot(53).price = 12800;
    slot(53).quantity = 0;
    await poll();
    expect(await openGuard()).toHaveLength(1);
    slot(53).price = 79900;
    slot(53).quantity = 9;
    await poll();
    expect(await openGuard()).toEqual([]);
  });

  it("prislarm för en automat som inte längre läses från Vndy stängs", async () => {
    const [gone] = await asUser(owner, (tx) =>
      tx
        .insert(s.machines)
        .values({
          organizationId: orgId,
          code: "BL-009",
          name: "Bortkopplad",
          activeFrom: "2026-01-01",
        })
        .returning(),
    );
    const k = `price_guard:${gone!.id}:5`;
    await raiseSystemAlert(db(), {
      organizationId: orgId,
      kind: "price_guard",
      key: k,
      severity: "warning",
      title: "Fack 5 i BL-009: priset i Vndy avviker – kontrollera",
      detail: "Test",
      rule: "Test",
      link: "/drift",
    });
    await poll();
    const open = await rows<{ incident_key: string }>(
      db(),
      sql`select incident_key from public.alerts
          where organization_id = ${orgId}::uuid and kind = 'price_guard' and status = 'open'
            and incident_key = ${k}`,
    );
    expect(open).toEqual([]);
  });

  it("godkännandena: bara ägare och admin läser och skriver", async () => {
    const count = (u: TestUser) =>
      asUser(u, (tx) =>
        one<{ n: number }>(
          tx,
          sql`select count(*)::int as n from public.vndy_price_acks
              where organization_id = ${orgId}::uuid`,
        ),
      ).then((r) => r.n);
    expect(await count(owner)).toBe(1);
    expect(await count(refiller)).toBe(0);
    expect(await count(viewer)).toBe(0);
    const forged = await asUser(refiller, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`insert into public.vndy_price_acks (organization_id, machine_id, slot_no,
                product_id, price_ore)
              values (${orgId}::uuid, ${machineId}::uuid, 51, 'p_a', 1)`,
        ),
      ),
    );
    expect(forged.ok).toBe(false);
  });
});

describe("RLS", () => {
  it("historiken: bara ägare och admin; ingen klient skriver", async () => {
    const admin = await createMember(orgId, "admin");
    const outsider = await createUser();
    const count = (u: TestUser, table: string) =>
      asUser(u, (tx) =>
        one<{ n: number }>(
          tx,
          sql`select count(*)::int as n from ${sql.raw(`public.${table}`)}
              where organization_id = ${orgId}::uuid`,
        ),
      ).then((r) => r.n);
    expect(await count(owner, "vndy_lane_events")).toBeGreaterThan(0);
    expect(await count(admin, "vndy_lane_events")).toBeGreaterThan(0);
    for (const u of [refiller, viewer, outsider]) {
      expect(await count(u, "vndy_lane_events")).toBe(0);
    }
    // Kapaciteten och statusen (inga kronor): påfyllaren och läsaren läser, utomstående inte.
    expect(await count(refiller, "vndy_lane_settings")).toBeGreaterThan(0);
    expect(await count(viewer, "vndy_lane_settings")).toBeGreaterThan(0);
    expect(await count(outsider, "vndy_lane_settings")).toBe(0);

    const forged = await asUser(owner, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`insert into public.vndy_lane_events (organization_id, data_source_id,
                source_machine_id, slot_no, kind, source, read_at)
              select organization_id, data_source_id, source_machine_id, 1, 'pris', 'binderlab', now()
              from public.vndy_lanes where organization_id = ${orgId}::uuid limit 1`,
        ),
      ),
    );
    expect(forged.ok).toBe(false);
    // Läsaren kan inte skriva kapaciteten direkt heller.
    const viewerWrite = await asUser(viewer, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`update public.vndy_lane_settings set capacity = 1
              where organization_id = ${orgId}::uuid`,
        ),
      ),
    );
    const unchanged = await settings();
    expect(viewerWrite.ok === false || unchanged.every((x) => x.capacity !== 1)).toBe(true);
    // Statusens person sätts av databasen, inte av klienten.
    await asUser(refiller, (tx) =>
      tx.execute(
        sql`update public.vndy_lane_settings set count_status = 'behover_raknas',
              count_reason = 'manuell'
            where organization_id = ${orgId}::uuid and slot_no = 51`,
      ),
    );
    const by = await one<{ by: string | null }>(
      db(),
      sql`select count_status_by::text as by from public.vndy_lane_settings
          where organization_id = ${orgId}::uuid and slot_no = 51`,
    );
    expect(by.by).toBe(refiller.id);
  });

  it("påfyllaren kan inte skriva orsaken 'needs_refund' eller ett köp själv", async () => {
    const tries = [
      sql`insert into public.vndy_lane_settings (organization_id, machine_id, slot_no,
            count_status, count_reason)
          values (${orgId}::uuid, ${machineId}::uuid, 60, 'behover_raknas', 'needs_refund')`,
      sql`insert into public.vndy_lane_settings (organization_id, machine_id, slot_no,
            count_status, count_reason, count_trade_no)
          values (${orgId}::uuid, ${machineId}::uuid, 61, 'behover_raknas', 'manuell', 'q_falsk')`,
      sql`update public.vndy_lane_settings set count_reason = 'needs_refund'
          where organization_id = ${orgId}::uuid and slot_no = 51`,
    ];
    for (const q of tries) {
      const r = await asUser(refiller, (tx) => attempt(tx, (sp) => sp.execute(q)));
      expect(r.ok).toBe(false);
    }
    // created_by skrivs av databasen (den inloggade), inte av klienten.
    await asUser(refiller, (tx) =>
      tx.execute(
        sql`insert into public.vndy_lane_settings (organization_id, machine_id, slot_no,
              capacity, created_by)
            values (${orgId}::uuid, ${machineId}::uuid, 62, 4, ${owner.id}::uuid)`,
      ),
    );
    const createdBy = await one<{ by: string | null }>(
      db(),
      sql`select created_by::text as by from public.vndy_lane_settings
          where organization_id = ${orgId}::uuid and machine_id = ${machineId}::uuid
            and slot_no = 62`,
    );
    expect(createdBy.by).toBe(refiller.id);
    // Kapaciteten går fortfarande att ändra på ett fack som väntar efter ett köp.
    await asPostgres((tx) =>
      tx.execute(
        sql`update public.vndy_lane_settings set count_status = 'behover_raknas',
              count_reason = 'needs_refund', count_trade_no = 'q_test'
            where organization_id = ${orgId}::uuid and slot_no = 52`,
      ),
    );
    await saveVndyLaneSettingsFor(
      await viewerFor(refiller, orgId),
      { machineId, lanes: [{ slotNo: 52, capacity: 7 }] },
      { serviceDb: db() },
    );
    expect((await settings()).find((x) => x.slot_no === 52)).toMatchObject({
      capacity: 7,
      count_status: "behover_raknas",
      count_reason: "needs_refund",
    });
  });
});
