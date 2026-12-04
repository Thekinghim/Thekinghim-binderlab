/**
 * Nayax-inloggning (automatiskt) mot testdatabasen och låtsas-Nayax
 * (src/server/nayax/testing/fake-nayax-login.ts). Inga anrop till riktiga Nayax.
 *
 * - "Spara och testa inloggning": Lynx först; 403 på automaterna → Nayax-appen (MoMa) en gång.
 *   Vägen sparas i config ("moma"), lösenord och sessionstoken bara i Vault.
 * - Hämtningen läser in köpen (samma avstämning och dubblettskydd som filen).
 * - En utgången session: en automatisk inloggning, sedan högst en per 6 timmar.
 * - En misslyckad automatisk inloggning stoppar allt (halted): inga fler anrop förrän ägaren
 *   testar igen. Fel uppgifter hos Lynx: MoMa provas inte.
 * - Tvåsteg och spärr: inget kringgås, inget nytt försök.
 * - "Stoppa", "Ta bort inloggningen", och att påfyllare, butiker och demo inte kommer åt något.
 */

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as s from "../../src/db/schema";
import { listOrganizationsFor } from "../../src/server/access";
import type { Viewer } from "../../src/server/data/core/loaders";
import {
  NayaxLoginError,
  pollAllNayaxLoginSources,
  pollNayaxLogin,
} from "../../src/server/nayax/login-sync";
import {
  deleteNayaxLoginFor,
  loadNayaxPanelFor,
  NayaxSetupError,
  saveAndTestNayaxLoginFor,
  stopNayaxLoginFor,
  testNayaxLoginFor,
  type NayaxDeps,
} from "../../src/server/nayax/manage";
import { nayaxCoversMachine } from "../../src/server/nayax/reconcile";
import {
  startFakeNayaxLogin,
  type FakeNayaxLogin,
} from "../../src/server/nayax/testing/fake-nayax-login";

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

const USERNAME = "agare@exempel.test";
const PASSWORD = "Lösen ord-12345";

async function viewerFor(u: TestUser, orgId: string): Promise<Viewer> {
  const user = { userId: u.id, email: u.email };
  const organization = (await listOrganizationsFor(user)).find((o) => o.id === orgId);
  if (!organization) throw new Error("Saknar medlemskap");
  return { user, organization };
}

interface Setup {
  owner: TestUser;
  orgId: string;
  fake: FakeNayaxLogin;
  now: Date;
  deps: () => NayaxDeps;
  viewer: () => Promise<Viewer>;
  sourceId: () => Promise<string>;
  config: () => Promise<Record<string, unknown>>;
}

async function setup(code: string, machineId: number, opts: { demo?: boolean } = {}) {
  const owner = await createUser();
  const orgId = await createOrg(owner);
  await asUser(owner, (tx) =>
    tx
      .insert(s.machines)
      .values({ organizationId: orgId, code, name: "Butiken", activeFrom: "2026-10-01" })
      .returning(),
  );
  if (opts.demo) {
    await asPostgres((tx) =>
      tx.execute(sql`update public.organizations set is_demo = true where id = ${orgId}::uuid`),
    );
  }
  const fake = await startFakeNayaxLogin(USERNAME, PASSWORD);
  fake.machines.push({ MachineID: machineId, MachineName: `Binderlab ${code}` });
  const st: Setup = {
    owner,
    orgId,
    fake,
    now: new Date("2026-12-04T10:00:00Z"),
    deps: () => ({
      serviceDb: db(),
      login: {
        lynxBaseUrl: fake.lynxBaseUrl,
        momaBaseUrl: fake.momaBaseUrl,
        now: () => st.now,
      },
    }),
    viewer: () => viewerFor(owner, orgId),
    sourceId: async () =>
      (
        await one<{ id: string }>(
          db(),
          sql`select id::text as id from public.data_sources
              where organization_id = ${orgId}::uuid and provider = 'nayax'`,
        )
      ).id,
    config: async () =>
      (
        await one<{ config: Record<string, unknown> }>(
          db(),
          sql`select config from public.data_sources
              where organization_id = ${orgId}::uuid and provider = 'nayax'`,
        )
      ).config,
  };
  return st;
}

/** En butiksanvändare (rollen store hör till en butik). */
async function storeMember(orgId: string): Promise<TestUser> {
  const u = await createUser();
  await asPostgres(async (tx) => {
    const [shop] = await tx
      .insert(s.stores)
      .values({ organizationId: orgId, name: "Testbutik" })
      .returning();
    await tx
      .insert(s.memberships)
      .values({ organizationId: orgId, userId: u.id, role: "store", storeId: shop!.id });
  });
  return u;
}

/** Påfyllare i butiken (rollen finns inte i schemats typ, därför SQL). */
async function machineRefiller(orgId: string): Promise<TestUser> {
  const u = await createUser();
  await asPostgres((tx) =>
    tx.execute(
      sql`insert into public.memberships (organization_id, user_id, role)
          values (${orgId}::uuid, ${u.id}::uuid, 'machine_refiller')`,
    ),
  );
  return u;
}

const later = (st: Setup, ms: number) => {
  st.now = new Date(st.now.getTime() + ms);
};

function loginOf(config: Record<string, unknown>) {
  return (config.nayax as Record<string, Record<string, unknown>>).login!;
}

function pollDeps(st: Setup) {
  return { db: db(), ...st.deps().login };
}

describe("Nayax-inloggning: Lynx 403 → Nayax-appen, hämtning, utgången session, stopp", () => {
  let st: Setup;

  beforeAll(async () => {
    st = await setup("BL-301", 943301);
    st.fake.lynxForbidden = true; // användaren saknar Lynx-rollen
  });
  afterAll(async () => {
    await st.fake.close();
  });

  it("spara och testa: Lynx en gång (403), MoMa en gång, vägen 'moma' sparas, köpen hämtas", async () => {
    st.fake.momaSales.set(943301, [
      {
        transactionId: 7700001,
        machineId: 943301,
        productName: "Okänd vara(0)",
        settlementValue: 79,
        authorizationValue: 79,
        currencyCode: "SEK",
        authorizationTime: "2026-12-04T09:55:00",
        settled: true,
      },
    ]);
    const r = await saveAndTestNayaxLoginFor(
      await st.viewer(),
      { username: USERNAME, password: PASSWORD },
      st.deps(),
    );
    expect(r).toMatchObject({
      ok: true,
      method: "moma",
      lynx: { ok: false, outcome: "forbidden" },
      moma: { ok: true },
      machines: 1,
      fetched: 1,
      created: 1,
    });
    expect(r.lynx.message).toMatch(/Lynx-rollen/);
    expect(st.fake.signIns("lynx")).toBe(1);
    expect(st.fake.signIns("moma")).toBe(1);

    const config = await st.config();
    const text = JSON.stringify(config);
    expect(text).not.toContain(PASSWORD);
    for (const t of st.fake.issued) expect(text).not.toContain(t);
    expect(loginOf(config)).toMatchObject({
      username: USERNAME,
      method: "moma",
      halted: false,
      lastSignInOk: true,
    });
    // Lösenordet och sessionen finns bara i Vault.
    const vault = await one<{ login: Record<string, unknown>; session: Record<string, unknown> }>(
      db(),
      sql`select private.nayax_read_login(${await st.sourceId()}::uuid) as login,
                 private.nayax_read_session(${await st.sourceId()}::uuid) as session`,
    );
    expect(vault.login).toEqual({ usr: USERNAME, pwd: PASSWORD });
    expect(vault.session).toMatchObject({ method: "moma", token: st.fake.issued.at(-1) });

    const orders = await rows<{ provider: string; external_id: string }>(
      db(),
      sql`select ds.provider::text as provider, o.external_id from public.orders o
          join public.data_sources ds on ds.id = o.data_source_id
          where o.organization_id = ${st.orgId}::uuid`,
    );
    expect(orders).toEqual([{ provider: "nayax", external_id: "7700001" }]);

    // Kortet: användarnamnet och läget, aldrig lösenordet.
    const panel = await loadNayaxPanelFor(await st.viewer());
    expect(panel.source?.login).toMatchObject({
      username: USERNAME,
      method: "moma",
      halted: false,
    });
    expect(JSON.stringify(panel)).not.toContain(PASSWORD);
  });

  it("cron: samma köp en gång, ingen ny inloggning när sessionen gäller", async () => {
    later(st, 5 * 60_000);
    const results = await pollAllNayaxLoginSources(pollDeps(st));
    const mine = results.find((x) => x.organizationId === st.orgId);
    expect(mine).toMatchObject({ ok: true, signedIn: false, fetched: 1, summary: null });
    expect(st.fake.signIns()).toBe(2);
  });

  it("utgången session: en automatisk inloggning, sedan högst en per 6 timmar", async () => {
    const id = await st.sourceId();
    st.fake.expireSessions();
    later(st, 5 * 60_000);
    const first = await pollNayaxLogin(pollDeps(st), id);
    expect(first).toMatchObject({ ok: true, signedIn: true });
    expect(st.fake.signIns("moma")).toBe(2);
    expect(st.fake.signIns("lynx")).toBe(1);

    st.fake.expireSessions();
    later(st, 60 * 60_000);
    const second = await pollNayaxLogin(pollDeps(st), id);
    expect(second).toMatchObject({ ok: false, skipped: "waiting", signedIn: false });
    expect(st.fake.signIns()).toBe(3);

    // Utan session görs inga anrop alls förrän 6 timmar har gått.
    const calls = st.fake.calls.length;
    later(st, 60 * 60_000);
    expect(await pollNayaxLogin(pollDeps(st), id)).toMatchObject({ skipped: "waiting" });
    expect(st.fake.calls.length).toBe(calls);
  });

  it("en misslyckad automatisk inloggning stoppar allt; ingen ny inloggning efteråt", async () => {
    const id = await st.sourceId();
    st.fake.password = "ändrat-hos-nayax";
    later(st, 6 * 3_600_000);
    const r = await pollNayaxLogin(pollDeps(st), id);
    expect(r).toMatchObject({ ok: false, skipped: "halted" });
    expect(r.message).toMatch(/Automatisk inloggning misslyckades/);
    expect(r.message).not.toContain(PASSWORD);
    expect(st.fake.signIns()).toBe(4);
    expect(loginOf(await st.config())).toMatchObject({ halted: true, lastSignInOk: false });

    // Stoppad: varken cron eller en direkt hämtning anropar Nayax.
    const calls = st.fake.calls.length;
    for (let i = 0; i < 3; i++) {
      later(st, 7 * 3_600_000);
      const all = await pollAllNayaxLoginSources(pollDeps(st));
      expect(all.find((x) => x.organizationId === st.orgId)).toBeUndefined();
      expect(await pollNayaxLogin(pollDeps(st), id, { force: true })).toMatchObject({
        skipped: "halted",
      });
    }
    expect(st.fake.calls.length).toBe(calls);
  });

  it("ägarens test med fel lösenord: ett Lynx-försök, MoMa provas inte; för tätt nekas utan anrop", async () => {
    st.fake.lynxForbidden = true;
    const lynxBefore = st.fake.signIns("lynx");
    const momaBefore = st.fake.signIns("moma");
    const r = await testNayaxLoginFor(await st.viewer(), st.deps());
    expect(r).toMatchObject({ ok: false, lynx: { outcome: "bad_credentials" }, moma: null });
    expect(st.fake.signIns("lynx") - lynxBefore).toBe(1);
    expect(st.fake.signIns("moma") - momaBefore).toBe(0);
    expect(loginOf(await st.config())).toMatchObject({ halted: true });

    const calls = st.fake.calls.length;
    await expect(testNayaxLoginFor(await st.viewer(), st.deps())).rejects.toBeInstanceOf(
      NayaxLoginError,
    );
    expect(st.fake.calls.length).toBe(calls);
  });

  it("nya uppgifter startar hämtningen igen; Stoppa stoppar den", async () => {
    later(st, 60_000);
    const r = await saveAndTestNayaxLoginFor(
      await st.viewer(),
      { username: USERNAME, password: "ändrat-hos-nayax" },
      st.deps(),
    );
    expect(r).toMatchObject({ ok: true, method: "moma" });
    expect(loginOf(await st.config())).toMatchObject({ halted: false, lastSignInOk: true });

    await stopNayaxLoginFor(await st.viewer(), st.deps());
    expect(loginOf(await st.config())).toMatchObject({ halted: true, lastErrorKind: "stopped" });
    const calls = st.fake.calls.length;
    later(st, 5 * 60_000);
    const all = await pollAllNayaxLoginSources(pollDeps(st));
    expect(all.find((x) => x.organizationId === st.orgId)).toBeUndefined();
    expect(st.fake.calls.length).toBe(calls);
    const session = await one<{ v: unknown }>(
      db(),
      sql`select private.nayax_read_session(${await st.sourceId()}::uuid) as v`,
    );
    expect(session.v).toEqual({});
  });

  it("ta bort inloggningen: hemligheterna töms och läget försvinner", async () => {
    await deleteNayaxLoginFor(await st.viewer(), st.deps());
    const config = await st.config();
    expect((config.nayax as Record<string, unknown>).login).toBeUndefined();
    const v = await one<{ v: unknown }>(
      db(),
      sql`select private.nayax_read_login(${await st.sourceId()}::uuid) as v`,
    );
    expect(v.v).toEqual({});
  });
});

describe("Nayax-inloggning via Lynx (rollen finns)", () => {
  let st: Setup;
  beforeAll(async () => {
    st = await setup("BL-302", 943302);
  });
  afterAll(async () => {
    await st.fake.close();
  });

  it("Lynx räcker: vägen 'lynx-login', MoMa provas inte", async () => {
    st.fake.lynxSales.set(943302, [
      {
        TransactionID: 7700101,
        MachineID: 943302,
        SettlementValue: 99,
        CurrencyCode: "SEK",
        AuthorizationDateTimeGMT: "2026-12-04T09:58:00",
      },
    ]);
    const r = await saveAndTestNayaxLoginFor(
      await st.viewer(),
      { username: USERNAME, password: PASSWORD },
      st.deps(),
    );
    expect(r).toMatchObject({ ok: true, method: "lynx-login", moma: null, created: 1 });
    expect(st.fake.signIns("lynx")).toBe(1);
    expect(st.fake.signIns("moma")).toBe(0);
    // Nayax täcker automaten (lastOkAt i inloggningens läge): inga preliminära order där.
    expect(loginOf(await st.config()).lastOkAt).toBe(st.now.toISOString());
    const machine = await one<{ id: string }>(
      db(),
      sql`select id::text as id from public.machines where organization_id = ${st.orgId}::uuid`,
    );
    const covers = (at: Date) =>
      db().transaction((tx) => nayaxCoversMachine(tx, st.orgId, machine.id, at));
    expect(await covers(st.now)).toBe(true);
    await stopNayaxLoginFor(await st.viewer(), st.deps());
    expect(await covers(st.now)).toBe(false);
  });
});

describe("Nayax-inloggning: tvåsteg och spärr kringgås aldrig", () => {
  let st: Setup;
  beforeAll(async () => {
    st = await setup("BL-303", 943303);
  });
  afterAll(async () => {
    await st.fake.close();
  });

  it("tvåstegsverifiering: tydligt besked, MoMa provas inte, hämtningen stoppad", async () => {
    st.fake.lynxSignIn = () => ({ status: 200, body: { ok: false, mfaRequired: true } });
    const r = await saveAndTestNayaxLoginFor(
      await st.viewer(),
      { username: USERNAME, password: PASSWORD },
      st.deps(),
    );
    expect(r.ok).toBe(false);
    expect(r.message).toBe(
      "Nayax kräver tvåstegsverifiering – be Nayax-supporten om API-behörighet.",
    );
    expect(st.fake.signIns("moma")).toBe(0);
    expect(loginOf(await st.config())).toMatchObject({ halted: true });
  });

  it("spärr (minutesToUnlock > 0): inget nytt försök förrän spärren har gått ut", async () => {
    later(st, 60_000);
    st.fake.lynxSignIn = () => ({ status: 200, body: { ok: false, minutesToUnlock: 12 } });
    const r = await testNayaxLoginFor(await st.viewer(), st.deps());
    expect(r).toMatchObject({ ok: false, lynx: { outcome: "locked" }, moma: null });
    expect(r.message).toMatch(/spärrat hos Nayax i 12 min/);
    const calls = st.fake.calls.length;
    later(st, 5 * 60_000);
    await expect(testNayaxLoginFor(await st.viewer(), st.deps())).rejects.toThrow(/spärrat/);
    // Samma användarnamn igen: spärren står kvar.
    await expect(
      saveAndTestNayaxLoginFor(
        await st.viewer(),
        { username: USERNAME, password: PASSWORD },
        st.deps(),
      ),
    ).rejects.toThrow(/spärrat/);
    expect(st.fake.calls.length).toBe(calls);
    later(st, 8 * 60_000);
    st.fake.lynxSignIn = null;
    const ok = await testNayaxLoginFor(await st.viewer(), st.deps());
    expect(ok).toMatchObject({ ok: true, method: "lynx-login" });
  });
});

describe("Nayax-inloggning: bara ägare och admin, aldrig i en demo", () => {
  let st: Setup;
  beforeAll(async () => {
    st = await setup("BL-304", 943304);
    await saveAndTestNayaxLoginFor(
      await st.viewer(),
      { username: USERNAME, password: PASSWORD },
      st.deps(),
    );
  });
  afterAll(async () => {
    await st.fake.close();
  });

  it("påfyllare, butiksroller och läsare kan inte spara eller ta bort; ingen läser Vault", async () => {
    const id = await st.sourceId();
    for (const role of ["refiller", "machine_refiller", "store", "viewer"] as const) {
      const u =
        role === "store"
          ? await storeMember(st.orgId)
          : role === "machine_refiller"
            ? await machineRefiller(st.orgId)
            : await createMember(st.orgId, role);
      const save = await asUser(u, (tx) =>
        attempt(tx, (sp) =>
          sp.execute(sql`select public.nayax_save_login(${st.orgId}::uuid, ${id}::uuid, 'x', 'y')`),
        ),
      );
      expect(save.ok, role).toBe(false);
      const del = await asUser(u, (tx) =>
        attempt(tx, (sp) =>
          sp.execute(sql`select public.nayax_delete_login(${st.orgId}::uuid, ${id}::uuid)`),
        ),
      );
      expect(del.ok, role).toBe(false);
      for (const fn of ["nayax_read_login", "nayax_read_session", "nayax_clear_session"]) {
        const read = await asUser(u, (tx) =>
          attempt(tx, (sp) =>
            sp.execute(sql`select ${sql.identifier("private")}.${sql.identifier(fn)}(${id}::uuid)`),
          ),
        );
        expect(read.ok, `${role} ${fn}`).toBe(false);
      }
      if (role !== "viewer") {
        // Påfyllare och butiker ser inte datakällan alls.
        const seen = await asUser(u, (tx) =>
          tx.execute(sql`select config from public.data_sources where id = ${id}::uuid`),
        );
        expect(Array.from(seen)).toHaveLength(0);
      }
    }
    // Ägaren läser inte heller Vault direkt.
    const own = await asUser(st.owner, (tx) =>
      attempt(tx, (sp) => sp.execute(sql`select private.nayax_read_login(${id}::uuid)`)),
    );
    expect(own.ok).toBe(false);
  });

  it("en annan organisations ägare kommer inte åt källan", async () => {
    const other = await createUser();
    await createOrg(other);
    const id = await st.sourceId();
    const r = await asUser(other, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(sql`select public.nayax_save_login(${st.orgId}::uuid, ${id}::uuid, 'x', 'y')`),
      ),
    );
    expect(r.ok).toBe(false);
  });

  it("demo: ingen inloggning sparas", async () => {
    const demo = await setup("BL-305", 943305, { demo: true });
    try {
      await expect(
        saveAndTestNayaxLoginFor(
          await demo.viewer(),
          { username: USERNAME, password: PASSWORD },
          demo.deps(),
        ),
      ).rejects.toBeInstanceOf(NayaxSetupError);
      expect(demo.fake.calls).toEqual([]);
    } finally {
      await demo.fake.close();
    }
  });
});

/** En fetch som håller det första anropet som matchar tills testet släpper det. */
function gatedFetch(match: (url: string) => boolean) {
  let release!: () => void;
  let reached!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const hit = new Promise<void>((r) => (reached = r));
  let armed = true;
  const f: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (armed && match(url)) {
      armed = false;
      reached();
      await gate;
    }
    return fetch(input, init);
  };
  return { fetch: f, reached: hit, release: () => release() };
}

const isSignIn = (url: string) => url.endsWith("/signin");

describe("Nayax-inloggning: aldrig två inloggningar för en handling (granskning)", () => {
  it("dubbelklick på 'Spara och testa' (fel lösenord): ett enda försök hos Nayax", async () => {
    const st = await setup("BL-306", 943306);
    try {
      const g = gatedFetch(isSignIn);
      const deps = { ...st.deps(), login: { ...st.deps().login, fetch: g.fetch } };
      const input = { username: USERNAME, password: "fel-lösenord" };
      const first = saveAndTestNayaxLoginFor(await st.viewer(), input, deps);
      await g.reached;
      await expect(saveAndTestNayaxLoginFor(await st.viewer(), input, deps)).rejects.toBeInstanceOf(
        NayaxLoginError,
      );
      g.release();
      expect(await first).toMatchObject({ ok: false, lynx: { outcome: "bad_credentials" } });
      expect(st.fake.signIns()).toBe(1);
    } finally {
      await st.fake.close();
    }
  });

  it("'Stoppa' mitt i ett test släpper inte fram ett andra test samtidigt", async () => {
    const st = await setup("BL-307", 943307);
    try {
      await saveAndTestNayaxLoginFor(
        await st.viewer(),
        { username: USERNAME, password: PASSWORD },
        st.deps(),
      );
      expect(st.fake.signIns()).toBe(1);
      later(st, 60_000);
      const g = gatedFetch(isSignIn);
      const deps = { ...st.deps(), login: { ...st.deps().login, fetch: g.fetch } };
      const first = testNayaxLoginFor(await st.viewer(), deps);
      await g.reached;
      await stopNayaxLoginFor(await st.viewer(), deps);
      await expect(testNayaxLoginFor(await st.viewer(), deps)).rejects.toBeInstanceOf(
        NayaxLoginError,
      );
      g.release();
      await first;
      expect(st.fake.signIns()).toBe(2);
    } finally {
      await st.fake.close();
    }
  });

  it("hämtningen direkt efter ägarens test loggar aldrig in en gång till (401 på köpen)", async () => {
    const st = await setup("BL-308", 943308);
    try {
      const f: typeof fetch = async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        return url.includes("/lastSales")
          ? new Response(JSON.stringify({ message: "Unauthorized" }), { status: 401 })
          : fetch(input, init);
      };
      const deps = { ...st.deps(), login: { ...st.deps().login, fetch: f } };
      const r = await saveAndTestNayaxLoginFor(
        await st.viewer(),
        { username: USERNAME, password: PASSWORD },
        deps,
      );
      expect(r).toMatchObject({ ok: true, method: "lynx-login" });
      expect(st.fake.signIns()).toBe(1);
    } finally {
      await st.fake.close();
    }
  });

  it("två körningar samtidigt: den gamla sessionens 401 raderar inte den nya sessionen", async () => {
    const st = await setup("BL-309", 943309);
    try {
      await saveAndTestNayaxLoginFor(
        await st.viewer(),
        { username: USERNAME, password: PASSWORD },
        st.deps(),
      );
      const id = await st.sourceId();
      st.fake.expireSessions();
      later(st, 5 * 60_000);
      const g = gatedFetch((url) => /\/v1\/machines(\?|$)/.test(url));
      const slow = pollNayaxLogin({ ...pollDeps(st), fetch: g.fetch }, id);
      await g.reached;
      const fast = await pollNayaxLogin(pollDeps(st), id);
      expect(fast).toMatchObject({ ok: true, signedIn: true });
      g.release();
      await slow;
      expect(st.fake.signIns()).toBe(2);
      const session = await one<{ v: Record<string, unknown> }>(
        db(),
        sql`select private.nayax_read_session(${id}::uuid) as v`,
      );
      expect(session.v.token).toBe(st.fake.issued.at(-1));
      later(st, 5 * 60_000);
      expect(await pollNayaxLogin(pollDeps(st), id)).toMatchObject({ ok: true, signedIn: false });
      expect(st.fake.signIns()).toBe(2);
    } finally {
      await st.fake.close();
    }
  });

  it("ett test som avbröts mitt i (processen dog): ingen automatisk inloggning efteråt", async () => {
    const st = await setup("BL-310", 943310);
    try {
      await saveAndTestNayaxLoginFor(
        await st.viewer(),
        { username: USERNAME, password: PASSWORD },
        st.deps(),
      );
      later(st, 60_000);
      // Inloggningen svarar aldrig (som om servern dog mitt i testet).
      let reached!: () => void;
      const hit = new Promise<void>((r) => (reached = r));
      const hang: typeof fetch = async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        if (isSignIn(url)) {
          reached();
          return new Promise<Response>(() => undefined);
        }
        return fetch(input, init);
      };
      void testNayaxLoginFor(await st.viewer(), {
        ...st.deps(),
        login: { ...st.deps().login, fetch: hang },
      });
      await hit;
      const before = st.fake.signIns();
      later(st, 10 * 60_000);
      await pollNayaxLogin(pollDeps(st), await st.sourceId());
      expect(st.fake.signIns()).toBe(before);
    } finally {
      await st.fake.close();
    }
  });
});
