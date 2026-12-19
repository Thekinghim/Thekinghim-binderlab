/**
 * Platsdelning ("Var är vi", POST /api/plats/v1/owntracks och /plats) mot testdatabasen:
 *
 * - Bara ägare och admin börjar dela, aldrig i en demo; bara hashen sparas; en ny telefon
 *   spärrar den gamla nyckeln; okänd, spärrad och felformad nyckel ger samma 401.
 * - Platsen sparas (bara den senaste, äldre ignoreras) och svaret är de ANDRAS plats.
 * - En person som inte längre är ägare/admin slutar synas och kan inte skicka.
 * - Sluta dela raderar platsen. Aldrig en annan organisations platser.
 */

import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { listOrganizationsFor } from "../../src/server/access";
import type { Viewer } from "../../src/server/data/core/loaders";
import { handleOwnTracks } from "../../src/server/plats/http";
import { hashLocationToken } from "../../src/server/plats/model";
import {
  loadPlatsFor,
  PlatsSetupError,
  startSharingFor,
  stopSharingFor,
} from "../../src/server/plats/store";
import type { RateLimiter } from "../../src/server/rate-limit";

import {
  asPostgres,
  createMember,
  createOrg,
  createUser,
  db,
  rows,
  type TestUser,
} from "./helpers";

vi.mock("server-only", () => ({}));

const NOW = new Date("2026-06-10T12:00:00Z");
const tst = (d: Date) => Math.floor(d.getTime() / 1000);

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

const basic = (token: string) => `Basic ${Buffer.from(`binderlab:${token}`).toString("base64")}`;

function post(auth: string | null, body: unknown, now = NOW) {
  const headers = new Headers({
    "x-forwarded-for": "203.0.113.9",
    "content-type": "application/json",
  });
  if (auth !== null) headers.set("authorization", auth);
  return handleOwnTracks(
    new Request("https://app.test/api/plats/v1/owntracks", {
      method: "POST",
      headers,
      body: body === undefined ? "" : JSON.stringify(body),
    }),
    { db: async () => db(), limiter: open, badLimiter: open, now: () => now },
  );
}

const loc = (lat: number, lon: number, at: Date, extra: object = {}) => ({
  _type: "location",
  tid: "XX",
  lat,
  lon,
  tst: tst(at),
  acc: 12,
  batt: 80,
  ...extra,
});

describe("platsdelning: OwnTracks och Var är vi", () => {
  let owner: TestUser;
  let admin: TestUser;
  let orgId: string;
  let otherOrg: string;
  let tOwner: string;
  let tAdmin: string;

  beforeAll(async () => {
    owner = await createUser();
    orgId = await createOrg(owner, "Plats A");
    admin = await createMember(orgId, "admin");
    const outsider = await createUser();
    otherOrg = await createOrg(outsider, "Plats B");
    await asPostgres((tx) =>
      tx.execute(
        sql`update public.profiles set display_name = 'Mike Larsson'
             where organization_id = ${orgId}::uuid and user_id = ${admin.id}::uuid`,
      ),
    );
    tOwner = (await startSharingFor(await viewerFor(owner, orgId))).token;
    tAdmin = (await startSharingFor(await viewerFor(admin, orgId))).token;
    const tOut = (await startSharingFor(await viewerFor(outsider, otherOrg))).token;
    expect((await post(basic(tOut), loc(59.33, 18.06, NOW))).status).toBe(200);
  });

  it("bara hashen sparas", async () => {
    const stored = await rows<{ token_hash: string }>(
      db(),
      sql`select token_hash from private.location_tokens where organization_id = ${orgId}::uuid
           and revoked_at is null order by created_at`,
    );
    expect(stored.map((r) => r.token_hash).sort()).toEqual(
      [hashLocationToken(tOwner), hashLocationToken(tAdmin)].sort(),
    );
  });

  it("sparar platsen och svarar med de andras plats (inte min egen, inte andra organisationer)", async () => {
    const r1 = await post(basic(tAdmin), loc(57.71, 11.97, NOW));
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual([]);

    const r2 = await post(basic(tOwner), loc(57.87, 11.98, NOW));
    expect(r2.status).toBe(200);
    const body = (await r2.json()) as Record<string, unknown>[];
    expect(body).toEqual([
      expect.objectContaining({ _type: "card", tid: "ML", name: "Mike Larsson" }),
      expect.objectContaining({ _type: "location", tid: "ML", lat: 57.71, lon: 11.97, batt: 80 }),
    ]);

    const view = await loadPlatsFor(await viewerFor(owner, orgId));
    expect(view.sharing).toBe(true);
    expect(view.people.map((p) => [p.me, p.latitude])).toEqual(
      expect.arrayContaining([
        [true, 57.87],
        [false, 57.71],
      ]),
    );
    expect(view.people).toHaveLength(2);
  });

  it("en äldre plats skriver inte över en nyare; skräp och tom kropp sparas inte", async () => {
    const before = new Date(NOW.getTime() - 60_000);
    expect((await post(basic(tAdmin), loc(1, 1, before))).status).toBe(200);
    expect((await post(basic(tAdmin), { _type: "location", lat: "x" })).status).toBe(200);
    expect((await post(basic(tAdmin), undefined)).status).toBe(200);
    const [row] = await rows<{ latitude: number }>(
      db(),
      sql`select latitude from private.member_locations where user_id = ${admin.id}::uuid`,
    );
    expect(Number(row!.latitude)).toBe(57.71);
  });

  it("okänd, felformad och saknad nyckel ger samma 401", async () => {
    for (const h of [
      null,
      basic(`blp_${"Z".repeat(43)}`),
      `Bearer ${tOwner}x`,
      `Basic ${tOwner}`,
      basic(tOwner.slice(0, -1)),
    ]) {
      const res = await post(h, loc(1, 1, NOW));
      expect(res.status).toBe(401);
      expect(Object.keys((await res.json()) as object)).toEqual(["error"]);
    }
  });

  it("läsare och påfyllare kan inte dela; en nedgraderad admin syns inte och får 401", async () => {
    for (const role of ["viewer", "refiller"] as const) {
      const u = await createMember(orgId, role);
      await expect(startSharingFor(await viewerFor(u, orgId))).rejects.toThrow();
    }
    await asPostgres((tx) =>
      tx.execute(
        sql`update public.memberships set role = 'refiller'
             where organization_id = ${orgId}::uuid and user_id = ${admin.id}::uuid`,
      ),
    );
    try {
      expect((await post(basic(tAdmin), loc(2, 2, NOW))).status).toBe(401);
      const view = await loadPlatsFor(await viewerFor(owner, orgId));
      expect(view.people.map((p) => p.me)).toEqual([true]);
    } finally {
      await asPostgres((tx) =>
        tx.execute(
          sql`update public.memberships set role = 'admin'
               where organization_id = ${orgId}::uuid and user_id = ${admin.id}::uuid`,
        ),
      );
    }
  });

  it("inte i en demo", async () => {
    await asPostgres((tx) =>
      tx.execute(sql`update public.organizations set is_demo = true where id = ${orgId}::uuid`),
    );
    try {
      expect((await post(basic(tOwner), loc(1, 1, NOW))).status).toBe(401);
      await expect(startSharingFor(await viewerFor(owner, orgId))).rejects.toBeInstanceOf(
        PlatsSetupError,
      );
    } finally {
      await asPostgres((tx) =>
        tx.execute(sql`update public.organizations set is_demo = false where id = ${orgId}::uuid`),
      );
    }
  });

  it("en ny telefon spärrar den gamla nyckeln; sluta dela raderar platsen", async () => {
    const v = await viewerFor(admin, orgId);
    const fresh = (await startSharingFor(v)).token;
    expect((await post(basic(tAdmin), loc(1, 1, NOW))).status).toBe(401);
    expect((await post(basic(fresh), loc(57.7, 12, NOW))).status).toBe(200);

    await stopSharingFor(v);
    expect((await post(basic(fresh), loc(1, 1, NOW))).status).toBe(401);
    const left = await rows<{ n: number }>(
      db(),
      sql`select count(*)::int as n from private.member_locations where user_id = ${admin.id}::uuid`,
    );
    expect(left[0]!.n).toBe(0);
    const view = await loadPlatsFor(await viewerFor(owner, orgId));
    expect(view.people.map((p) => p.me)).toEqual([true]);
    await expect(
      asPostgres((tx) =>
        tx.execute(
          sql`update private.location_tokens set revoked_at = null
               where user_id = ${admin.id}::uuid`,
        ),
      ),
    ).rejects.toSatisfy((e: unknown) =>
      /spärrad/.test(String((e as { cause?: Error }).cause?.message ?? (e as Error).message)),
    );
  });
});
