/**
 * Widgeten (GET /api/widget/v1/idag och Inställningar → Widget) mot testdatabasen:
 *
 * - Nyckeln: bara ägare och admin skapar, aldrig i en demo; bara hashen sparas; spärrad,
 *   okänd och felformad nyckel ger samma 401; en person som inte längre får se kronor
 *   (t.ex. blivit påfyllare) eller en organisation som blivit demo ger 401.
 * - Siffrorna: dagens räknade köp (inte testköp) per automat med moms, samma tid i går och
 *   samma veckodag förra veckan, i organisationens tidszon. Aldrig en annan organisations köp.
 */

import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { listOrganizationsFor } from "../../src/server/access";
import type { Viewer } from "../../src/server/data/core/loaders";
import type { RateLimiter } from "../../src/server/rate-limit";
import { handleWidgetToday } from "../../src/server/widget/http";
import {
  createWidgetTokenFor,
  listWidgetTokensFor,
  revokeWidgetTokenFor,
  WidgetSetupError,
} from "../../src/server/widget/manage";
import { hashWidgetToken } from "../../src/server/widget/token";

import {
  addMember,
  asPostgres,
  createMember,
  createOrg,
  createUser,
  db,
  one,
  rows,
  type TestUser,
} from "./helpers";

vi.mock("server-only", () => ({}));

// Onsdag 10 juni 2026 kl 14:00 i Stockholm (sommartid, +2).
const NOW = new Date("2026-06-10T12:00:00Z");

const open: RateLimiter = {
  consume: async () => ({ allowed: true, retryAfterMs: 0 }),
  reset: async () => {},
};

async function viewerFor(u: TestUser, orgId: string): Promise<Viewer> {
  const user = { userId: u.id, email: u.email };
  const organization = (await listOrganizationsFor(user)).find((o) => o.id === orgId);
  if (!organization) throw new Error("Saknar medlemskap");
  return { user, organization };
}

function call(token: string | null, now = NOW, badLimiter: RateLimiter = open) {
  const headers = new Headers({ "x-forwarded-for": "203.0.113.7" });
  if (token !== null) headers.set("authorization", token);
  return handleWidgetToday(new Request("https://app.test/api/widget/v1/idag", { headers }), {
    db: async () => db(),
    limiter: open,
    badLimiter,
    now: () => now,
  });
}

interface Org {
  owner: TestUser;
  orgId: string;
  sourceId: string;
  machineA: string;
  machineB: string;
}

async function seedOrg(name: string): Promise<Org> {
  const owner = await createUser();
  const orgId = await createOrg(owner, name);
  return asPostgres(async (tx) => {
    await tx.execute(
      sql`update public.organizations set timezone = 'Europe/Stockholm' where id = ${orgId}::uuid`,
    );
    const sourceId = (
      await one<{ id: string }>(
        tx,
        sql`insert into public.data_sources (organization_id, provider, name, source_timezone)
            values (${orgId}::uuid, 'awish_grpc', 'Awish', 'Europe/Stockholm') returning id`,
      )
    ).id;
    const machine = async (code: string, mname: string) =>
      (
        await one<{ id: string }>(
          tx,
          sql`insert into public.machines (organization_id, code, name, active_from)
              values (${orgId}::uuid, ${code}, ${mname}, '2026-01-01') returning id`,
        )
      ).id;
    const machineA = await machine("BL-001", "Automat A");
    const machineB = await machine("BL-002", "Automat B");
    const store = (
      await one<{ id: string }>(
        tx,
        sql`insert into public.stores (organization_id, name) values (${orgId}::uuid, 'Söt och salt Teststad')
            returning id`,
      )
    ).id;
    await tx.execute(
      sql`insert into public.machine_placements (organization_id, machine_id, store_id, valid_from)
          values (${orgId}::uuid, ${machineA}::uuid, ${store}::uuid, '2026-01-01')`,
    );
    return { owner, orgId, sourceId, machineA, machineB };
  });
}

let n = 0;
async function order(o: Org, machineId: string | null, at: string, ore: number, test = false) {
  n += 1;
  const ext = `w-${o.orgId.slice(0, 8)}-${n}`;
  await asPostgres((tx) =>
    tx.execute(
      sql`insert into public.orders
            (organization_id, data_source_id, external_id, raw_title, ordered_at, amount_ore,
             payment_method, machine_id, source_hash, test_purchase_at)
          values (${o.orgId}::uuid, ${o.sourceId}::uuid, ${ext}, 'x', ${at}::timestamptz, ${ore},
                  'Card', ${machineId}::uuid, md5(${ext}), ${test ? at : null}::timestamptz)`,
    ),
  );
}

describe("widgeten: dagens försäljning med en personlig nyckel", () => {
  let a: Org;
  let b: Org;
  let token: string;

  beforeAll(async () => {
    a = await seedOrg("Widget A");
    b = await seedOrg("Widget B");
    // I dag (10 juni, Stockholm): A 2 köp, B 1 köp, ett testköp, ett köp utan automat.
    await order(a, a.machineA, "2026-06-10T07:15:00Z", 7900);
    await order(a, a.machineA, "2026-06-10T11:30:00Z", 19900);
    await order(a, a.machineB, "2026-06-10T09:00:00Z", 130000);
    await order(a, a.machineB, "2026-06-10T10:00:00Z", 50000, true);
    await order(a, null, "2026-06-10T08:00:00Z", 6900);
    // 23:30 i går UTC = 01:30 i dag i Stockholm: räknas i dag.
    await order(a, a.machineA, "2026-06-09T23:30:00Z", 1000);
    // I går: före och efter samma klockslag (14:00).
    await order(a, a.machineA, "2026-06-09T10:00:00Z", 20000);
    await order(a, a.machineA, "2026-06-09T15:00:00Z", 99900);
    // Samma veckodag förra veckan, före klockslaget.
    await order(a, a.machineB, "2026-06-03T08:00:00Z", 40000);
    // Den andra organisationen säljer också i dag.
    await order(b, b.machineA, "2026-06-10T09:00:00Z", 77700);

    token = (await createWidgetTokenFor(await viewerFor(a.owner, a.orgId), { label: "iPhone" }))
      .token;
  });

  it("bara hashen sparas, och nyckeln syns i ägarens lista med prefix", async () => {
    const stored = await rows<{ token_hash: string; token_prefix: string }>(
      db(),
      sql`select token_hash, token_prefix from private.widget_tokens
           where organization_id = ${a.orgId}::uuid`,
    );
    expect(stored).toEqual([
      { token_hash: hashWidgetToken(token), token_prefix: token.slice(0, 10) },
    ]);
    const list = await listWidgetTokensFor(await viewerFor(a.owner, a.orgId));
    expect(list).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain(token);
  });

  it("dagens siffror: räknade köp per automat, i går och förra veckan vid samma tid", async () => {
    const res = await call(`Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");
    const body = (await res.json()) as Record<string, unknown> & {
      machines: { code: string; name: string; kr: number; count: number }[];
    };
    expect(body).toMatchObject({
      date: "2026-06-10",
      timeZone: "Europe/Stockholm",
      totalKr: 79 + 199 + 1300 + 69 + 10,
      count: 5,
      lastAt: "2026-06-10T11:30:00.000Z",
      yesterdayKr: 200,
      lastWeekKr: 400,
    });
    expect(body.machines).toEqual([
      expect.objectContaining({ code: "BL-002", name: "Automat B", kr: 1300, count: 1 }),
      expect.objectContaining({ code: "BL-001", name: "Teststad", kr: 288, count: 3 }),
      expect.objectContaining({ code: "", name: "Utan automat", kr: 69, count: 1 }),
    ]);
    // Per timme i Stockholms tid (sommartid, UTC+2); testköpet räknas inte.
    const hours = Array.from({ length: 24 }, () => 0);
    Object.assign(hours, { 1: 10, 9: 79, 10: 69, 11: 1300, 13: 199 });
    expect(body.hours).toEqual(hours);
    expect(JSON.stringify(body)).not.toContain("777");
  });

  it("okänd, felformad och saknad nyckel ger samma 401", async () => {
    const other = `blw_${"Z".repeat(43)}`;
    for (const h of [null, `Bearer ${other}`, token, `Basic ${token}`, `Bearer ${token}x`]) {
      const res = await call(h);
      expect(res.status).toBe(401);
      expect(Object.keys((await res.json()) as object)).toEqual(["error"]);
    }
  });

  it("för många felaktiga nycklar från samma adress ger 429", async () => {
    const closed: RateLimiter = {
      consume: async () => ({ allowed: false, retryAfterMs: 30_000 }),
      reset: async () => {},
    };
    const res = await call(`Bearer blw_${"Y".repeat(43)}`, NOW, closed);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("30");
  });

  it("en person som inte längre får se kronor, och en demo, får 401", async () => {
    const admin = await createMember(a.orgId, "admin");
    const t = (await createWidgetTokenFor(await viewerFor(admin, a.orgId), { label: "" })).token;
    expect((await call(`Bearer ${t}`)).status).toBe(200);
    await asPostgres((tx) =>
      tx.execute(
        sql`update public.memberships set role = 'refiller'
             where organization_id = ${a.orgId}::uuid and user_id = ${admin.id}::uuid`,
      ),
    );
    expect((await call(`Bearer ${t}`)).status).toBe(401);

    await asPostgres((tx) =>
      tx.execute(sql`update public.organizations set is_demo = true where id = ${a.orgId}::uuid`),
    );
    try {
      expect((await call(`Bearer ${token}`)).status).toBe(401);
      await expect(
        createWidgetTokenFor(await viewerFor(a.owner, a.orgId), { label: "" }),
      ).rejects.toBeInstanceOf(WidgetSetupError);
    } finally {
      await asPostgres((tx) =>
        tx.execute(
          sql`update public.organizations set is_demo = false where id = ${a.orgId}::uuid`,
        ),
      );
    }
    expect((await call(`Bearer ${token}`)).status).toBe(200);
  });

  it("läsare och påfyllare kan inte skapa nycklar; ingen kan spärra någon annans", async () => {
    for (const role of ["viewer", "refiller"] as const) {
      const u = await createMember(a.orgId, role);
      await expect(
        createWidgetTokenFor(await viewerFor(u, a.orgId), { label: "" }),
      ).rejects.toThrow();
    }
    const ownerB = b.owner;
    await addMember(a.orgId, ownerB, "admin");
    const id = (await listWidgetTokensFor(await viewerFor(a.owner, a.orgId)))[0]!.id;
    await expect(
      revokeWidgetTokenFor(await viewerFor(ownerB, a.orgId), { id }),
    ).rejects.toBeInstanceOf(WidgetSetupError);
    expect((await call(`Bearer ${token}`)).status).toBe(200);
  });

  it("en spärrad nyckel ger 401 och kan inte öppnas igen", async () => {
    const v = await viewerFor(a.owner, a.orgId);
    const id = (await listWidgetTokensFor(v)).find((t) => !t.revokedAt)!.id;
    await revokeWidgetTokenFor(v, { id });
    expect((await call(`Bearer ${token}`)).status).toBe(401);
    await expect(
      asPostgres((tx) =>
        tx.execute(sql`update private.widget_tokens set revoked_at = null where id = ${id}::uuid`),
      ),
    ).rejects.toSatisfy((e: unknown) =>
      /spärrad/.test(String((e as { cause?: Error }).cause?.message ?? (e as Error).message)),
    );
  });

  it("högst fem aktiva nycklar per person", async () => {
    const v = await viewerFor(a.owner, a.orgId);
    for (let i = 0; i < 5; i += 1) await createWidgetTokenFor(v, { label: "" });
    await expect(createWidgetTokenFor(v, { label: "" })).rejects.toThrow(/5 nycklar/);
  });
});
