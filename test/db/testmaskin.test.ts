/**
 * Testmaskin (machines.is_test, 20270113000000_testmaskin.sql) mot testdatabasen:
 *
 * - setTestMachineFor: ägaren slår på och av, påfyllaren och läsaren nekas, ändringen
 *   loggas i audit_log, okänt id och fel värde ger ett begripligt fel,
 * - larmjobbet: en offline testmaskin larmar inte, en vanlig automat gör det,
 * - Kräver åtgärd (flottans läge + hemActions): testmaskinen står inte där och räknas inte;
 *   den listas för sig med den grå etiketten "Testmaskin",
 * - köp på testmaskinen blir testköp (t12_test_machine) och syns på automatens sida; köp från
 *   innan den blev testmaskin räknas som förut,
 * - larm som är öppna när automaten blir testmaskin stängs tyst (ingen "löst"),
 * - Redigera sparar Testmaskin i samma transaktion som de andra fälten,
 * - ingen säljnotis för köp på en testmaskin,
 * - vakten, självkontrollen, "Awish saknar N köp" och Fyll på tar inte med testmaskinen,
 * - scripts/db/set-test-machine-lib.ts: organisationen och koden måste träffa exakt en
 *   automat, annars ändras inget.
 *
 * Bara påhittade namn och koder.
 */

import { sql } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { hemActions } from "../../src/analytics/home-v2";
import {
  loadMachineOrdersFor,
  setTestMachineFor,
  updateMachineFor,
  type Viewer,
} from "../../src/app/(app)/automater/_lib/service";
import { loadFillDataFor } from "../../src/app/fyll-pa/_lib/data";
import * as s from "../../src/db/schema";
import { listOrganizationsFor } from "../../src/server/access";
import { evaluateOrganization } from "../../src/server/alerts/evaluate";
import { loadMissingSalesTodayFor } from "../../src/server/awish/stock-gap-notice";
import { loadAwishWatchFacts } from "../../src/server/monitoring/watch";
import type { PushSender } from "../../src/server/notify/push";
import { runSaleNotifications } from "../../src/server/sales-push/job";
import { saveSalePushPref } from "../../src/server/sales-push/prefs";
import { queryAwishReads } from "../../src/server/self-check/queries";
import { parseTestMachineArgs, setTestMachineByCode } from "../../scripts/db/set-test-machine-lib";

import {
  asPostgres,
  asUser,
  createMember,
  createOrg,
  createUser,
  db,
  rows,
  uniqueSuffix,
  type TestUser,
} from "./helpers";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => {}, revalidateTag: () => {} }));

async function viewerFor(u: TestUser, orgId: string): Promise<Viewer> {
  const user = { userId: u.id, email: u.email };
  const organization = (await listOrganizationsFor(user)).find((o) => o.id === orgId);
  if (!organization) throw new Error("Saknar medlemskap");
  return { user, organization };
}

/** 14:00 i Stockholm, en vanlig måndag. */
const NOW = new Date("2026-11-02T13:00:00Z");
const HOUR = 3_600_000;

let owner: TestUser;
let ownerV: Viewer;
let orgId: string;
let orgName: string;
let normalId: string;
let testId: string;
let sourceId: string;
let titleId: string;
let suffix: string;

/** Sätter is_test direkt (som systemet), utan tjänsten. */
const setFlag = (machineId: string, on: boolean) =>
  asPostgres((tx) =>
    tx.execute(sql`update public.machines set is_test = ${on} where id = ${machineId}::uuid`),
  );

/** En order från Awish-källan på automaten; ger id och om den blev testköp. */
async function addOrder(
  machineId: string | null,
  ext: string,
  over: { orderedAt?: Date; importId?: string } = {},
): Promise<{ id: string; test: boolean }> {
  const [o] = await asPostgres((tx) =>
    tx
      .insert(s.orders)
      .values({
        organizationId: orgId,
        dataSourceId: sourceId,
        externalId: ext,
        rawTitle: "Påhittat pack",
        titleId,
        orderedAt: over.orderedAt ?? new Date("2026-11-01T10:00:00Z"),
        amountOre: 4_900,
        paymentMethod: "card",
        machineId,
        sourceHash: ext,
        ...(over.importId ? { importId: over.importId } : {}),
      })
      .returning({ id: s.orders.id, testPurchaseAt: s.orders.testPurchaseAt }),
  );
  return { id: o!.id, test: o!.testPurchaseAt !== null };
}

beforeAll(async () => {
  suffix = uniqueSuffix().slice(-6).toUpperCase();
  owner = await createUser(`tm-owner-${uniqueSuffix()}@test.binderlab.se`);
  orgName = `Testmaskin ${uniqueSuffix()}`;
  orgId = await createOrg(owner, orgName);
  ownerV = await viewerFor(owner, orgId);
  const ids = await asUser(owner, async (tx) => {
    const org = { organizationId: orgId };
    const [store] = await tx
      .insert(s.stores)
      .values({ ...org, name: "Påhittbutiken" })
      .returning();
    const machines = await tx
      .insert(s.machines)
      .values([
        { ...org, code: `XN-${suffix}`, name: "Vanliga", activeFrom: "2026-10-01" },
        { ...org, code: `XT-${suffix}`, name: "Pillmaskinen", activeFrom: "2026-10-01" },
      ])
      .returning();
    for (const m of machines) {
      await tx
        .insert(s.machinePlacements)
        .values({ ...org, machineId: m.id, storeId: store!.id, validFrom: "2026-10-01" });
    }
    return {
      normal: machines.find((m) => m.name === "Vanliga")!.id,
      test: machines.find((m) => m.name === "Pillmaskinen")!.id,
    };
  });
  normalId = ids.normal;
  testId = ids.test;

  // Båda automaterna är offline enligt Awish sedan två timmar (skrivs bara av synken).
  await asPostgres(async (tx) => {
    const [source] = await tx
      .insert(s.dataSources)
      .values({ organizationId: orgId, provider: "awish_grpc", name: "Awish" })
      .returning();
    await tx.insert(s.sourceMachines).values(
      [normalId, testId].map((machineId, i) => ({
        organizationId: orgId,
        dataSourceId: source!.id,
        externalId: String(100 + i),
        machineId,
        awishOnline: false,
        awishSeenAt: NOW,
        awishOnlineAt: new Date(NOW.getTime() - 3 * HOUR),
        awishOfflineSince: new Date(NOW.getTime() - 2 * HOUR),
      })),
    );
    const [title] = await tx
      .insert(s.titles)
      .values({ organizationId: orgId, name: "Påhittat pack" })
      .returning();
    sourceId = source!.id;
    titleId = title!.id;
  });
  // Ett köp på automaten innan den blev testmaskin: det räknas som förut.
  expect((await addOrder(testId, `tm-${suffix}`)).test).toBe(false);
  // Ägaren vill ha "löst"-aviseringar (så att en falsk "online igen" skulle synas).
  await asUser(owner, (tx) =>
    tx
      .insert(s.alertSubscriptions)
      .values({ organizationId: orgId, userId: owner.id, channels: ["push"], notifyResolved: true })
      .onConflictDoUpdate({
        target: [s.alertSubscriptions.organizationId, s.alertSubscriptions.userId],
        set: { channels: ["push"], notifyResolved: true, active: true },
      }),
  );
});

describe("setTestMachineFor", () => {
  it("ägaren slår på; ändringen loggas i audit_log", async () => {
    expect(await setTestMachineFor(ownerV, { machineId: testId, isTest: true })).toEqual({
      ok: true,
      data: { code: `XT-${suffix}`, isTest: true },
    });
    const [m] = await rows<{ is_test: boolean }>(
      db(),
      sql`select is_test from public.machines where id = ${testId}::uuid`,
    );
    expect(m?.is_test).toBe(true);
    const audit = await rows<{ actor_id: string }>(
      db(),
      sql`select actor_id from public.audit_log
          where table_name = 'machines' and row_id = ${testId} and action = 'update'`,
    );
    expect(audit.map((a) => a.actor_id)).toContain(owner.id);
  });

  it("påfyllaren och läsaren nekas; fel indata ger ett begripligt fel", async () => {
    for (const role of ["refiller", "viewer"] as const) {
      const v = await viewerFor(await createMember(orgId, role), orgId);
      expect(await setTestMachineFor(v, { machineId: testId, isTest: false })).toEqual({
        ok: false,
        error: "Bara ägare och admin kan ändra automater.",
      });
    }
    expect((await setTestMachineFor(ownerV, { machineId: "nej", isTest: true })).ok).toBe(false);
    expect((await setTestMachineFor(ownerV, { machineId: testId, isTest: "ja" })).ok).toBe(false);
    expect(
      await setTestMachineFor(ownerV, {
        machineId: "00000000-0000-4000-8000-000000000000",
        isTest: true,
      }),
    ).toEqual({ ok: false, error: "Automaten finns inte." });
    const [m] = await rows<{ is_test: boolean }>(
      db(),
      sql`select is_test from public.machines where id = ${testId}::uuid`,
    );
    expect(m?.is_test).toBe(true);
  });
});

describe("larm och Kräver åtgärd", () => {
  it("larmjobbet: bara den vanliga automaten larmar offline", async () => {
    const summary = await evaluateOrganization(db(), orgId, NOW);
    expect(summary.status).toBe("ok");
    const alerts = await rows<{ machine_id: string | null; kind: string }>(
      db(),
      sql`select machine_id::text as machine_id, kind from public.alerts
          where organization_id = ${orgId}::uuid and status = 'open'`,
    );
    expect(alerts).toContainEqual({ machine_id: normalId, kind: "machine_offline" });
    expect(alerts.some((a) => a.machine_id === testId)).toBe(false);
  });

  it("Kräver åtgärd: testmaskinen står inte där; den listas för sig som Testmaskin", async () => {
    const { loadFleetStateFor } = await import("../../src/server/data/v2/fleet");
    const fleet = await loadFleetStateFor(ownerV, NOW, {
      economy: Promise.resolve({ rows: new Map(), medianProfitPerDayOre: 50_000 }),
    });
    expect(fleet.machines.map((m) => m.id)).toEqual([normalId]);
    expect(fleet.counts.offline).toBe(1);
    expect(fleet.testMachines?.map((m) => [m.id, m.statusLabel, m.economy])).toEqual([
      [testId, "Testmaskin", null],
    ]);
    const actions = hemActions({ machines: fleet.machines, economy: true });
    const ids = actions.rows.map((r) => r.machineId);
    expect(ids).toContain(normalId);
    expect(ids).not.toContain(testId);
  });

  it("köp på testmaskinen blir testköp och syns på automatens sida", async () => {
    const onTest = await addOrder(testId, `tm2-${suffix}`, {
      orderedAt: new Date("2026-11-02T09:00:00Z"),
    });
    const onNormal = await addOrder(normalId, `tn2-${suffix}`, {
      orderedAt: new Date("2026-11-02T09:00:00Z"),
    });
    expect(onTest.test).toBe(true);
    expect(onNormal.test).toBe(false);
    // En order utan automat som kopplas till testmaskinen i efterhand blir också testköp.
    const later = await addOrder(null, `tm3-${suffix}`, {
      orderedAt: new Date("2026-11-02T09:05:00Z"),
    });
    expect(later.test).toBe(false);
    await asPostgres((tx) =>
      tx.execute(
        sql`update public.orders set machine_id = ${testId}::uuid where id = ${later.id}::uuid`,
      ),
    );
    const [marked] = await rows<{ test: boolean }>(
      db(),
      sql`select test_purchase_at is not null as test from public.orders
          where id = ${later.id}::uuid`,
    );
    expect(marked?.test).toBe(true);
    // Automatens sida visar alla köp på testmaskinen, även testköpen.
    const orders = await loadMachineOrdersFor(ownerV, testId);
    expect(orders.recent.map((o) => o.id).sort()).toContain(onTest.id);
    expect(orders.recent).toHaveLength(3);
    expect(orders.firstOrderDate).toBe("2026-11-01");
    // Den vanliga automatens sida visar inga testköp (bara sin egen order).
    expect((await loadMachineOrdersFor(ownerV, normalId)).recent.map((o) => o.id)).toEqual([
      onNormal.id,
    ]);
  });

  it("avslaget igen: automaten larmar som vanligt", async () => {
    expect((await setTestMachineFor(ownerV, { machineId: testId, isTest: false })).ok).toBe(true);
    await evaluateOrganization(db(), orgId, new Date(NOW.getTime() + 10 * 60_000));
    const alerts = await rows<{ machine_id: string | null }>(
      db(),
      sql`select machine_id::text as machine_id from public.alerts
          where organization_id = ${orgId}::uuid and status = 'open' and kind = 'machine_offline'`,
    );
    expect(alerts.map((a) => a.machine_id).sort()).toEqual([normalId, testId].sort());
  });

  it("påslaget medan larmet är öppet (Redigera): larmet stängs tyst, inget 'löst'", async () => {
    // Redigera sparar Testmaskin i samma transaktion som de andra fälten.
    expect(
      await updateMachineFor(ownerV, {
        machineId: testId,
        name: "Pillmaskinen",
        activeFrom: "2026-10-01",
        isTest: true,
      }),
    ).toEqual({ ok: true });
    const [flag] = await rows<{ is_test: boolean }>(
      db(),
      sql`select is_test from public.machines where id = ${testId}::uuid`,
    );
    expect(flag?.is_test).toBe(true);
    // 50 minuter efter förra körningen: utan stängningen hade larmet lösts och aviserats.
    await evaluateOrganization(db(), orgId, new Date(NOW.getTime() + 60 * 60_000));
    const alerts = await rows<{ id: string; machine_id: string; status: string }>(
      db(),
      sql`select id::text as id, machine_id::text as machine_id, status::text as status
          from public.alerts
          where organization_id = ${orgId}::uuid and kind = 'machine_offline'`,
    );
    expect(alerts.filter((a) => a.machine_id === testId).map((a) => a.status)).toEqual(["closed"]);
    expect(alerts.filter((a) => a.machine_id === normalId).map((a) => a.status)).toEqual(["open"]);
    const testAlert = alerts.find((a) => a.machine_id === testId)!.id;
    const resolved = await rows<{ n: number }>(
      db(),
      sql`select count(*)::int as n
          from public.alert_deliveries d, jsonb_array_elements(d.items) x
          where d.organization_id = ${orgId}::uuid and x ->> 'reason' = 'resolved'
            and x ->> 'incidentId' = ${testAlert}`,
    );
    expect(resolved[0]?.n).toBe(0);
  });
});

describe("andra delar hoppar över testmaskinen", () => {
  it("ingen säljnotis för köp på testmaskinen", async () => {
    await asUser(owner, (tx) =>
      saveSalePushPref(tx, { orgId, userId: owner.id, email: owner.email }, { on: true }),
    );
    await asPostgres(async (tx) => {
      await tx.insert(s.pushSubscriptions).values({
        organizationId: orgId,
        userId: owner.id,
        endpoint: `https://fcm.googleapis.com/fcm/send/testmaskin-${suffix}`,
        p256dh: "p".repeat(40),
        authSecret: "a".repeat(16),
      });
    });
    const [imp] = await asPostgres((tx) =>
      tx
        .insert(s.imports)
        .values({
          organizationId: orgId,
          dataSourceId: sourceId,
          trigger: "schedule",
          fileName: "Awish API",
          fileSha256: "c".repeat(64),
          storagePath: `${orgId}/${sourceId}/awish.json`,
          parserVersion: "awish-grpc@1",
          status: "succeeded",
        })
        .returning(),
    );
    const justNow = new Date(Date.now() - 60_000);
    // Köpt innan automaten blev testmaskin men sparat nu (räknas), sedan testmaskin igen.
    await setFlag(testId, false);
    const early = await addOrder(testId, `sp1-${suffix}`, {
      orderedAt: justNow,
      importId: imp!.id,
    });
    await setFlag(testId, true);
    const onTest = await addOrder(testId, `sp2-${suffix}`, {
      orderedAt: justNow,
      importId: imp!.id,
    });
    const onNormal = await addOrder(normalId, `sp3-${suffix}`, {
      orderedAt: justNow,
      importId: imp!.id,
    });
    expect([early.test, onTest.test, onNormal.test]).toEqual([false, true, false]);
    const sent: unknown[] = [];
    const sender: PushSender = {
      kind: "outbox",
      async send(_target, payload) {
        sent.push(payload);
        return { ok: true, detail: "test" };
      },
    };
    await runSaleNotifications(db(), { only: [orgId], sender });
    const claimed = await rows<{ order_id: string }>(
      db(),
      sql`select order_id::text as order_id from public.sale_notifications
          where organization_id = ${orgId}::uuid`,
    );
    expect(claimed.map((c) => c.order_id)).toEqual([onNormal.id]);
    expect(sent).toHaveLength(1);
  });

  it("vakten, självkontrollen, saknade köp och Fyll på tar inte med testmaskinen", async () => {
    const [gapSource] = await asPostgres((tx) =>
      tx
        .insert(s.dataSources)
        .values({ organizationId: orgId, provider: "awish_stock_gap", name: "Saldot" })
        .returning(),
    );
    const now = new Date();
    await asPostgres(async (tx) => {
      for (const machineId of [normalId, testId]) {
        // Sändningen till Awish felade, facken lästes för länge sedan och ett köp saknas.
        await tx.execute(sql`
          insert into public.automation_log (organization_id, kind, machine_id, occurred_at)
          values (${orgId}::uuid, 'awish_push_failed', ${machineId}::uuid, now() - interval '2 hours')`);
        await tx.execute(sql`
          update public.stock_locations
             set awish_synced_at = now() - interval '3 hours',
                 awish_fill = ${JSON.stringify([
                   { title_id: titleId, units: 2, capacity: 10, channels: 1, empty: 0 },
                 ])}::jsonb
           where organization_id = ${orgId}::uuid and machine_id = ${machineId}::uuid
             and kind = 'machine'`);
        await tx.insert(s.orders).values({
          organizationId: orgId,
          dataSourceId: gapSource!.id,
          externalId: `gap-${machineId}`,
          rawTitle: "Påhittat pack",
          titleId,
          orderedAt: now,
          amountOre: 4_900,
          paymentMethod: "Card",
          machineId,
          sourceHash: `gap-${machineId}`,
          stockGapFrom: new Date(now.getTime() - 30 * 60_000),
        });
      }
    });

    const watch = await loadAwishWatchFacts(db(), orgId);
    expect(watch.push?.pendingMachines).toBe(1);
    expect(watch.linkedStock).toHaveLength(1);

    const reads = await queryAwishReads(db(), orgId);
    expect(reads.map((r) => r.machineId)).toContain(normalId);
    expect(reads.map((r) => r.machineId)).not.toContain(testId);

    expect(await loadMissingSalesTodayFor(ownerV, now)).toBe(1);

    const fill = await loadFillDataFor(ownerV, now);
    expect(fill.machines.map((m) => m.id)).toContain(normalId);
    expect(fill.machines.map((m) => m.id)).not.toContain(testId);

    await setFlag(testId, false);
  });
});

describe("skriptet set-test-machine", () => {
  const url = process.env.DATABASE_URL_TEST!;
  const pg = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
  afterAll(async () => {
    await pg.end({ timeout: 5 });
  });

  it("läser --org, --code och --value och nekar konstiga värden", () => {
    expect(parseTestMachineArgs(["--org", "Min-Org", "--code", "XT-1", "--value", "ON"])).toEqual({
      org: "min-org",
      code: "XT-1",
      value: "on",
    });
    expect(() => parseTestMachineArgs(["--code", "XT-1", "--value", "on"])).toThrow(/--org/);
    expect(() => parseTestMachineArgs(["--org", "a b", "--code", "XT-1", "--value", "on"])).toThrow(
      /--org/,
    );
    expect(() => parseTestMachineArgs(["--org", "o", "--value", "on"])).toThrow(/--code/);
    expect(() =>
      parseTestMachineArgs(["--org", "o", "--code", "x'; drop", "--value", "on"]),
    ).toThrow();
    expect(() =>
      parseTestMachineArgs(["--org", "o", "--code", "XT-1", "--value", "kanske"]),
    ).toThrow();
  });

  it("exakt en träff ändras och skrivs ut; samma värde igen ändrar inget", async () => {
    const on = await setTestMachineByCode(pg, { org: orgId, code: `XT-${suffix}`, value: "on" });
    expect(on).toEqual({
      ok: true,
      changed: true,
      row: {
        id: testId,
        code: `XT-${suffix}`,
        name: "Pillmaskinen",
        isTest: true,
        organizationName: orgName,
      },
    });
    const again = await setTestMachineByCode(pg, {
      org: orgId,
      code: `XT-${suffix}`,
      value: "on",
    });
    expect(again.ok && again.changed).toBe(false);
  });

  it("samma kod i två organisationer: bara den valda ändras", async () => {
    const other = await createUser(`tm-other-${uniqueSuffix()}@test.binderlab.se`);
    const otherOrg = await createOrg(other, `Annan ${uniqueSuffix()}`);
    await asUser(other, (tx) =>
      tx
        .insert(s.machines)
        .values({ organizationId: otherOrg, code: `XN-${suffix}`, name: "Dubbel" }),
    );
    const flags = () =>
      rows<{ organization_id: string; is_test: boolean }>(
        db(),
        sql`select organization_id::text as organization_id, is_test from public.machines
            where code = ${`XN-${suffix}`}`,
      );
    const r = await setTestMachineByCode(pg, { org: otherOrg, code: `XN-${suffix}`, value: "on" });
    expect(r.ok && r.row.name).toBe("Dubbel");
    expect(Object.fromEntries((await flags()).map((f) => [f.organization_id, f.is_test]))).toEqual({
      [orgId]: false,
      [otherOrg]: true,
    });
    // Med slug: organisationens egen slug.
    const [slug] = await rows<{ slug: string }>(
      db(),
      sql`select slug from public.organizations where id = ${orgId}::uuid`,
    );
    const mine = await setTestMachineByCode(pg, {
      org: slug!.slug,
      code: `XN-${suffix}`,
      value: "on",
    });
    expect(mine.ok && mine.row.id).toBe(normalId);
    expect(Object.fromEntries((await flags()).map((f) => [f.organization_id, f.is_test]))).toEqual({
      [orgId]: true,
      [otherOrg]: true,
    });
    await setTestMachineByCode(pg, { org: orgId, code: `XN-${suffix}`, value: "off" });
  });

  it("okänd organisation eller kod: inget ändras", async () => {
    expect(await setTestMachineByCode(pg, { org: orgId, code: "XQ-INGEN", value: "on" })).toEqual({
      ok: false,
      error: `Ingen automat har koden XQ-INGEN i ${orgName}.`,
    });
    expect(
      await setTestMachineByCode(pg, { org: "finns-inte-alls", code: `XN-${suffix}`, value: "on" }),
    ).toEqual({ ok: false, error: "Ingen organisation har id eller slug finns-inte-alls." });
    const [n] = await rows<{ is_test: boolean }>(
      db(),
      sql`select is_test from public.machines where id = ${normalId}::uuid`,
    );
    expect(n?.is_test).toBe(false);
  });
});
