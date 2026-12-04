/**
 * Påfyllning till Awish när webbpanelen nekar inloggningen: API-reserven (gRPC UpdateProduct)
 * i läget Webbpanelen, mot testdatabasen och lokala låtsas-Awish (webbpanelen och gRPC på
 * 127.0.0.1). Testet når aldrig riktiga Awish.
 *
 *  - nekad inloggning: automaterna går via API:t med samma absoluta antal, bara antalet
 *    skickas (vara, pris, status och kategori orörda), hälsan "push" sparas med open_api,
 *  - brytaren öppen eller ingen webbinloggning: API:t direkt, ingen ny inloggning,
 *  - "Försök igen" och den automatiska körningen (cron) tömmer kön via API:t,
 *  - API:t felar: automaten väntar som förut,
 *  - nekad signering eller AWISH_PUSH_API_FALLBACK=false: ingen reserv.
 */

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import * as s from "../../src/db/schema";
import { listOrganizationsFor } from "../../src/server/access";
import type { Viewer } from "../../src/server/data/core/loaders";

import { asPostgres, asUser, createOrg, createUser, db, one, rows, type TestUser } from "./helpers";

vi.mock("server-only", () => ({}));

const { saveAwishCredentialsFor, saveAwishWebCredentialsFor, setAwishWebPushFor } =
  await import("../../src/server/awish/manage");
const { startFakeAwishWeb } = await import("../../src/server/awish/testing/fake-web-server");
const { startFakeAwish } = await import("../../src/server/awish/testing/fake-server");
const { createAwishWebClient } = await import("../../src/server/awish/web-client");
const ws = await import("../../src/server/awish/web-service");
const { pushRefillToAwish, refillPushBypassesWebBreaker } =
  await import("../../src/server/awish/control/refill-push");
const { ensureApiState, updateApiState } = await import("../../src/server/awish/control/state");
const { breakerOpen } = await import("../../src/server/awish/health");
const { pendingAwishPushes } = await import("../../src/server/varde/log");

type FakeWeb = Awaited<ReturnType<typeof startFakeAwishWeb>>;
type FakeGrpc = Awaited<ReturnType<typeof startFakeAwish>>;

const CLOCK = 1_762_250_000_000;
let web: FakeWeb;
let grpc: FakeGrpc;

const makeClient = (o: Parameters<typeof createAwishWebClient>[0] = {}) =>
  createAwishWebClient({ ...o, baseUrl: web.baseUrl, now: () => CLOCK });
const env = (extra: Record<string, string> = {}) => ({
  AWISH_CONTROL_ENDPOINT: "plain",
  AWISH_GRPC_ADDRESS: grpc.address,
  ...extra,
});
const deps = (extra: Record<string, string> = {}) => ({
  serviceDb: db(),
  makeClient,
  sleep: async () => {},
  control: { env: env(extra) },
});

const signins = () => web.state.calls.filter((c) => c.operationName === "Signin").length;
const webWrites = () => web.state.calls.filter((c) => c.operationName === "UpdateProduct").length;
const grpcWrites = () => grpc.state.calls.filter((c) => c.method === "UpdateProduct");

async function viewerFor(u: TestUser, orgId: string): Promise<Viewer> {
  const user = { userId: u.id, email: u.email };
  const organization = (await listOrganizationsFor(user)).find((o) => o.id === orgId);
  if (!organization) throw new Error("Saknar medlemskap");
  return { user, organization };
}

interface Org {
  owner: TestUser;
  orgId: string;
  sourceId: string;
  machineId: string;
  locationId: string;
  viewer: Viewer;
}

/**
 * Ny organisation: gRPC-nycklarna, webbinloggningen och automat "7". `webLogin` false: push
 * påslagen men webbinloggningen borta ur Vault efteråt.
 */
async function freshOrg(webLogin = true): Promise<Org> {
  const owner = await createUser();
  const orgId = await createOrg(owner);
  const [m] = await asUser(owner, (tx) =>
    tx
      .insert(s.machines)
      .values([
        { organizationId: orgId, code: "BL-001", name: "Sega gubben", activeFrom: "2026-10-01" },
      ])
      .returning(),
  );
  const viewer = await viewerFor(owner, orgId);
  const { dataSourceId: sourceId } = await saveAwishCredentialsFor(viewer, {
    appId: grpc.state.appId,
    appSecret: grpc.state.appSecret,
    appKey: grpc.state.appKey,
  });
  await db().execute(sql`
    insert into public.source_machines (organization_id, data_source_id, external_id, external_name, machine_id)
    values (${orgId}::uuid, ${sourceId}::uuid, '7', 'Sega gubben', ${m!.id}::uuid)`);
  await saveAwishWebCredentialsFor(viewer, {
    email: web.state.email,
    password: web.state.password,
  });
  await setAwishWebPushFor(viewer, true);
  if (!webLogin) {
    await asPostgres((tx) =>
      tx.execute(sql`delete from vault.secrets where name = ${`${orgId}/awish_web:${sourceId}`}`),
    );
  }
  const loc = await one<{ id: string }>(
    db(),
    sql`select id from public.stock_locations where machine_id = ${m!.id}::uuid`,
  );
  return { owner, orgId, sourceId, machineId: m!.id, locationId: loc.id, viewer };
}

async function setLevel(o: Org, titleName: string, quantity: number): Promise<void> {
  await asPostgres(async (tx) => {
    const existing = Array.from(
      await tx.execute(
        sql`select id from public.titles where organization_id = ${o.orgId}::uuid and lower(name) = lower(${titleName})`,
      ),
    ) as Array<{ id: string }>;
    let titleId = existing[0]?.id;
    if (!titleId) {
      titleId = (
        Array.from(
          await tx.execute(
            sql`insert into public.titles (organization_id, name) values (${o.orgId}::uuid, ${titleName}) returning id`,
          ),
        )[0] as { id: string }
      ).id;
    }
    await tx.execute(sql`
      insert into public.stock_events
        (organization_id, location_id, title_id, kind, quantity, occurred_at, note)
      values (${o.orgId}::uuid, ${o.locationId}::uuid, ${titleId}::uuid, 'count', ${quantity}, now(), 'test')`);
  });
}

const pending = async (o: Org) => [...(await pendingAwishPushes(db(), o.orgId)).keys()];

async function pushHealth(o: Org) {
  const [row] = await rows<{
    active_route: string;
    last_success_route: string | null;
    last_error_kind: string | null;
    consecutive_failures: number;
  }>(
    db(),
    sql`select active_route, last_success_route, last_error_kind, consecutive_failures
        from public.awish_path_health
        where data_source_id = ${o.sourceId}::uuid and path = 'push'`,
  );
  return row;
}

async function logKinds(o: Org): Promise<string[]> {
  const r = await rows<{ kind: string }>(
    db(),
    sql`select kind from public.automation_log
        where organization_id = ${o.orgId}::uuid and machine_id = ${o.machineId}::uuid
        order by occurred_at, created_at`,
  );
  return r.map((x) => x.kind);
}

const slot71 = () => grpc.state.products["7"]![0]!;
const slot72 = () => grpc.state.products["7"]![1]!;

beforeAll(async () => {
  grpc = await startFakeAwish({
    machines: [{ id: "7", name: "Sega gubben", machine_no: "M7" }],
    products: {},
  });
  web = await startFakeAwishWeb({ now: () => CLOCK, products: {} });
});

beforeEach(() => {
  grpc.state.products["7"] = [
    {
      id: "71",
      channel: "A1",
      good: "30th Celebration",
      good_id: "501",
      category_id: "9",
      status: true,
      price: "189.00",
      current: 2,
      capacity: 10,
    },
    {
      id: "72",
      channel: "A2",
      good: "Surging Sparks",
      good_id: "502",
      status: true,
      price: "150.00",
      current: 4,
      capacity: 10,
    },
  ];
  web.state.products["7"] = [
    {
      id: 71,
      goodId: 501,
      goodName: "30th Celebration",
      status: true,
      currentInventory: 2,
      capacity: 10,
      channelName: "A1",
    },
  ];
  web.state.authFail = false;
  grpc.state.nextWriteError = null;
});

afterAll(async () => {
  await web.stop();
  await grpc.stop();
});

describe("påfyllning via Open API när webbpanelen nekar inloggningen", () => {
  it("nekad inloggning: samma absoluta antal via UpdateProduct, bara antalet, hälsan open_api", async () => {
    const o = await freshOrg();
    await setLevel(o, "30th Celebration", 6);
    web.state.authFail = true;
    const signinsBefore = signins();
    const writesBefore = grpcWrites().length;

    const r = await pushRefillToAwish(o.orgId, [o.machineId], {
      ...deps(),
      actorId: o.owner.id,
    });

    expect(signins() - signinsBefore).toBe(1);
    expect(webWrites()).toBe(0);
    expect(r.status).toBe("done");
    expect(r.machines).toHaveLength(1);
    expect(r.machines[0]).toMatchObject({ status: "pushed", slotsUpdated: 1 });
    // Exakt en skrivning: facket 71 till 6, utan vara, kategori eller status.
    const writes = grpcWrites().slice(writesBefore);
    expect(writes).toHaveLength(1);
    expect(writes[0]!.request.id).toBe("71");
    expect(writes[0]!.request.current_inventory).toBe("6");
    for (const field of ["good_id", "category_id", "status"]) {
      expect(writes[0]!.request[field] ?? null).toBeNull();
    }
    expect(slot71()).toMatchObject({
      current: 6,
      good: "30th Celebration",
      good_id: "501",
      category_id: "9",
      status: true,
      price: "189.00",
    });
    // Facket utan titel i Binderlab rörs inte.
    expect(slot72()).toMatchObject({ current: 4, good_id: "502", price: "150.00" });

    expect(await pending(o)).toEqual([]);
    expect(await pushHealth(o)).toMatchObject({
      active_route: "open_api",
      last_success_route: "open_api",
      last_error_kind: "auth",
      consecutive_failures: 0,
    });
    // Webbpanelens brytare står kvar (ingen ny inloggning på 6 h).
    expect(await breakerOpen(db(), o.sourceId, "push", "webbpanelen")).toBe(true);
    // Samma loggar som webbvägen: väntande först, sedan awish_push.
    expect((await logKinds(o)).at(-1)).toBe("awish_push");
    const action = await one<{ status: string; actor_id: string }>(
      db(),
      sql`select status, actor_id from public.awish_actions
          where organization_id = ${o.orgId}::uuid and kind = 'refill_push_api'`,
    );
    expect(action).toEqual({ status: "ok", actor_id: o.owner.id });

    // Nästa påfyllning medan brytaren är öppen: API:t direkt, ingen ny inloggning.
    await setLevel(o, "30th Celebration", 8);
    const again = await pushRefillToAwish(o.orgId, [o.machineId], deps());
    expect(again.machines[0]).toMatchObject({ status: "pushed", slotsUpdated: 1 });
    expect(signins() - signinsBefore).toBe(1);
    expect(slot71().current).toBe(8);
  });

  it("ingen webbinloggning sparad: API:t tar påfyllningen", async () => {
    const o = await freshOrg(false);
    await setLevel(o, "30th Celebration", 7);
    const signinsBefore = signins();
    const r = await pushRefillToAwish(o.orgId, [o.machineId], deps());
    expect(r).toMatchObject({ status: "done" });
    expect(r.machines[0]).toMatchObject({ status: "pushed", slotsUpdated: 1 });
    expect(signins()).toBe(signinsBefore);
    expect(slot71().current).toBe(7);
    expect(await pending(o)).toEqual([]);
  });

  it("webbpanelen fungerar: API:t används inte", async () => {
    const o = await freshOrg();
    await setLevel(o, "30th Celebration", 5);
    const writesBefore = grpcWrites().length;
    const r = await pushRefillToAwish(o.orgId, [o.machineId], deps());
    expect(r.machines[0]).toMatchObject({ status: "pushed", slotsUpdated: 1 });
    expect(grpcWrites().length).toBe(writesBefore);
    expect(web.state.products["7"]![0]!.currentInventory).toBe(5);
    expect(await pushHealth(o)).toMatchObject({ active_route: "webbpanelen" });
  });

  it("API:t felar också: automaten väntar, och Försök igen tömmer kön via API:t", async () => {
    const o = await freshOrg();
    await setLevel(o, "30th Celebration", 9);
    web.state.authFail = true;
    grpc.state.nextWriteError = { code: 14, details: "unavailable" };
    const r = await pushRefillToAwish(o.orgId, [o.machineId], deps());
    expect(r.machines[0]!.status).toBe("error");
    expect(await pending(o)).toEqual([o.machineId]);
    expect(slot71().current).toBe(2);
    expect(await pushHealth(o)).toMatchObject({ active_route: "open_api" });
    expect((await pushHealth(o))!.consecutive_failures).toBeGreaterThan(0);

    // "Försök igen" (Fyll på) med samma väg som påfyllningen.
    const signinsBefore = signins();
    const retry = await ws.retryPendingAwishPushes(o.orgId, [o.machineId], {
      ...deps(),
      push: (org, ids, d) => pushRefillToAwish(org, ids, { ...d, control: { env: env() } }),
    });
    expect(retry.pending).toEqual([]);
    expect(retry.push?.machines[0]).toMatchObject({ status: "pushed", slotsUpdated: 1 });
    expect(signins()).toBe(signinsBefore);
    expect(slot71().current).toBe(9);
  });

  it("den automatiska körningen provar trots webbpanelens brytare när API:t tar över", async () => {
    const o = await freshOrg();
    await setLevel(o, "30th Celebration", 7);
    // Webbvägen ensam: nekad inloggning, väntar, brytaren öppen.
    web.state.authFail = true;
    await ws.pushMachinesToAwish(o.orgId, [o.machineId], deps());
    expect(await pending(o)).toEqual([o.machineId]);
    expect(await breakerOpen(db(), o.sourceId, "push", "webbpanelen")).toBe(true);
    const later = () => new Date(Date.now() + 10 * 60_000);

    // Utan bypass: hoppas över som förut.
    const skipped = await ws.retryPendingAwishPushesForAll(db(), {
      deadline: Date.now() + 30_000,
      now: later,
      organizationIds: [o.orgId],
      push: (org, ids, d) => pushRefillToAwish(org, ids, { ...d, control: { env: env() } }),
    });
    expect(skipped).toMatchObject({ breaker: 1, tried: 0 });

    const signinsBefore = signins();
    const out = await ws.retryPendingAwishPushesForAll(db(), {
      deadline: Date.now() + 30_000,
      now: later,
      organizationIds: [o.orgId],
      makeClient,
      push: (org, ids, d) => pushRefillToAwish(org, ids, { ...d, control: { env: env() } }),
      bypassWebBreaker: (org) =>
        refillPushBypassesWebBreaker(org, { serviceDb: db(), control: { env: env() } }),
    });
    expect(out).toMatchObject({ tried: 1, cleared: 1, breaker: 0 });
    expect(signins()).toBe(signinsBefore);
    expect(slot71().current).toBe(7);
    expect(await pending(o)).toEqual([]);
  });

  it("den automatiska körningen loggar aldrig in i webbpanelen när API:t inte nås (brytaren öppen)", async () => {
    const o = await freshOrg();
    await setLevel(o, "30th Celebration", 7);
    web.state.authFail = true;
    await ws.pushMachinesToAwish(o.orgId, [o.machineId], deps());
    expect(await breakerOpen(db(), o.sourceId, "push", "webbpanelen")).toBe(true);
    const later = () => new Date(Date.now() + 10 * 60_000);
    // Adressen väljs automatiskt (som i produktion) och TLS-adressen svarar inte: API-vägen
    // blir "off" först när den provas, efter att körningen gått förbi brytaren.
    const deadEnv = { AWISH_GRPC_TLS_ADDRESS: "127.0.0.1:1" };

    const signinsBefore = signins();
    const out = await ws.retryPendingAwishPushesForAll(db(), {
      deadline: Date.now() + 30_000,
      now: later,
      organizationIds: [o.orgId],
      makeClient,
      push: (org, ids, d) => pushRefillToAwish(org, ids, { ...d, control: { env: deadEnv } }),
      bypassWebBreaker: (org) =>
        refillPushBypassesWebBreaker(org, { serviceDb: db(), control: { env: deadEnv } }),
    });
    expect(out.errors).toBe(0);
    // Ingen ny inloggning medan brytaren är öppen, och påfyllningen väntar kvar.
    expect(signins()).toBe(signinsBefore);
    expect(await pending(o)).toEqual([o.machineId]);
    expect(slot71().current).toBe(2);
  });

  it("nekad signering: ingen reserv, automaten väntar", async () => {
    const o = await freshOrg();
    await ensureApiState(db(), o.orgId, o.sourceId);
    await updateApiState(db(), o.orgId, o.sourceId, { signStatus: "failed" });
    await setLevel(o, "30th Celebration", 6);
    web.state.authFail = true;
    const writesBefore = grpcWrites().length;
    const r = await pushRefillToAwish(o.orgId, [o.machineId], deps());
    expect(r.machines[0]).toMatchObject({ status: "error", errorKind: "auth" });
    expect(grpcWrites().length).toBe(writesBefore);
    expect(await pending(o)).toEqual([o.machineId]);
    expect(
      await refillPushBypassesWebBreaker(o.orgId, { serviceDb: db(), control: { env: env() } }),
    ).toBe(false);
  });

  it("AWISH_PUSH_API_FALLBACK=false stänger av reserven", async () => {
    const o = await freshOrg();
    await setLevel(o, "30th Celebration", 6);
    web.state.authFail = true;
    const writesBefore = grpcWrites().length;
    const r = await pushRefillToAwish(
      o.orgId,
      [o.machineId],
      deps({ AWISH_PUSH_API_FALLBACK: "false" }),
    );
    expect(r.machines[0]).toMatchObject({ status: "error", errorKind: "auth" });
    expect(grpcWrites().length).toBe(writesBefore);
    expect(await pending(o)).toEqual([o.machineId]);
  });

  it("felaktig signatur från Awish: sparas som nekad, automaten väntar", async () => {
    const o = await freshOrg();
    await setLevel(o, "30th Celebration", 6);
    web.state.authFail = true;
    const mode = grpc.state.signMode;
    grpc.state.signMode = "full_sorted";
    try {
      const r = await pushRefillToAwish(o.orgId, [o.machineId], deps());
      expect(r.machines[0]!.status).toBe("error");
    } finally {
      grpc.state.signMode = mode;
    }
    expect(slot71().current).toBe(2);
    expect(await pending(o)).toEqual([o.machineId]);
    const state = await one<{ sign_status: string }>(
      db(),
      sql`select sign_status from public.awish_api_state where data_source_id = ${o.sourceId}::uuid`,
    );
    expect(state.sign_status).toBe("failed");
  });
});
