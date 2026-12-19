/**
 * "Var är vi" med iPhones Genvägar mot testdatabasen: nyckeln kräver att man delar, gäller
 * bara sin egen person, spärras när man slutar dela, och fel nyckel ger alltid 401.
 */

import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { listOrganizationsFor } from "../../src/server/access";
import type { Viewer } from "../../src/server/data/core/loaders";
import type { RateLimiter } from "../../src/server/rate-limit";
import { createShortcutKeyFor, handleShortcut } from "../../src/server/plats/shortcut";
import {
  loadPlatsFor,
  PlatsSetupError,
  startSharingFor,
  stopSharingFor,
} from "../../src/server/plats/store";

import { createMember, createOrg, createUser, db, rows, type TestUser } from "./helpers";

vi.mock("server-only", () => ({}));

const NOW = new Date("2026-06-10T12:00:00Z");
const open: RateLimiter = { consume: () => ({ allowed: true, retryAfterMs: 0 }), reset: () => {} };

async function viewerFor(u: TestUser, orgId: string): Promise<Viewer> {
  const user = { userId: u.id, email: u.email };
  const organization = (await listOrganizationsFor(user)).find((o) => o.id === orgId);
  if (!organization) throw new Error("Saknar medlemskap");
  return { user, organization };
}

function post(body: unknown, at = NOW) {
  return handleShortcut(
    new Request("https://x.test/api/plats/v1/genvag", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { db: async () => db(), limiter: open, badLimiter: open, now: () => at },
  );
}

describe("platsdelning med Genvägar", () => {
  let owner: TestUser;
  let mike: TestUser;
  let orgId: string;

  beforeAll(async () => {
    owner = await createUser();
    orgId = await createOrg(owner, "Genväg A");
    mike = await createMember(orgId, "owner");
  });

  it("kräver att man har godkänt att dela", async () => {
    const v = await viewerFor(owner, orgId);
    await expect(createShortcutKeyFor(v)).rejects.toBeInstanceOf(PlatsSetupError);
  });

  it("sparar platsen och syns för den andra; fel nyckel ger 401", async () => {
    const v = await viewerFor(owner, orgId);
    await startSharingFor(v, { consent: true });
    const { key } = await createShortcutKeyFor(v);

    expect((await post({ nyckel: key, lat: "57,7", lng: "11,97" })).status).toBe(200);
    expect((await post({ nyckel: key.slice(0, -1) + "A", lat: 57.7, lng: 11.97 })).status).toBe(
      401,
    );
    expect((await post({ nyckel: key })).status).toBe(401);

    const vm = await viewerFor(mike, orgId);
    await startSharingFor(vm, { consent: true });
    const seen = await loadPlatsFor(vm);
    const me = seen.people.find((p) => p.userId === owner.id);
    expect(me).toMatchObject({ latitude: 57.7, longitude: 11.97 });
    expect((await loadPlatsFor(v)).shortcut.lastSeenAt).not.toBeNull();
  });

  it("en ny nyckel spärrar den gamla, och sluta dela spärrar allt", async () => {
    const v = await viewerFor(owner, orgId);
    const a = await createShortcutKeyFor(v);
    const b = await createShortcutKeyFor(v);
    const later = new Date(NOW.getTime() + 60_000);
    expect((await post({ nyckel: a.key, lat: 57.8, lng: 11.9 }, later)).status).toBe(401);
    expect((await post({ nyckel: b.key, lat: 57.8, lng: 11.9 }, later)).status).toBe(200);

    await stopSharingFor(v);
    const evenLater = new Date(NOW.getTime() + 120_000);
    expect((await post({ nyckel: b.key, lat: 57.9, lng: 11.9 }, evenLater)).status).toBe(401);
    const left = await rows<{ n: number }>(
      db(),
      sql`select count(*)::int as n from private.location_shortcut_keys
           where user_id = ${owner.id}::uuid and revoked_at is null`,
    );
    expect(left[0]?.n).toBe(0);
  });
});
