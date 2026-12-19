/**
 * Platsdelning direkt i Binderlab ("Var är vi", /plats) mot testdatabasen:
 *
 * - Ömsesidigt godkännande: platsen sparas bara efter att personen godkänt (texten sparas),
 *   och man ser andras platser bara medan man själv delar.
 * - Bara ägare och admin, aldrig i en demo; en nedgraderad person syns inte.
 * - Bara den senaste platsen; en äldre skriver inte över en nyare.
 * - Sluta dela raderar godkännandet och platsen. Aldrig en annan organisations platser.
 */

import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { listOrganizationsFor } from "../../src/server/access";
import type { Viewer } from "../../src/server/data/core/loaders";
import { parseReport } from "../../src/server/plats/model";
import {
  loadPlatsFor,
  PlatsSetupError,
  reportLocationFor,
  startSharingFor,
  stopSharingFor,
} from "../../src/server/plats/store";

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
const later = (s: number) => new Date(NOW.getTime() + s * 1000);

async function viewerFor(u: TestUser, orgId: string): Promise<Viewer> {
  const user = { userId: u.id, email: u.email };
  const organization = (await listOrganizationsFor(user)).find((o) => o.id === orgId);
  if (!organization) throw new Error("Saknar medlemskap");
  return { user, organization };
}

function fix(lat: number, lng: number, when: Date, speed: number | null = null) {
  const f = parseReport({ lat, lng, accuracy: 10, heading: 90, speed, at: when.getTime() }, when);
  if (!f) throw new Error("ogiltig");
  return f;
}

describe("platsdelning i Binderlab: båda godkänner", () => {
  let owner: TestUser;
  let mike: TestUser;
  let orgId: string;

  beforeAll(async () => {
    owner = await createUser();
    orgId = await createOrg(owner, "Plats A");
    mike = await createMember(orgId, "owner");
    await asPostgres((tx) =>
      tx.execute(
        sql`update public.profiles set display_name = 'Mike Larsson'
             where organization_id = ${orgId}::uuid and user_id = ${mike.id}::uuid`,
      ),
    );
    // En annan organisation där någon delar: syns aldrig här.
    const outsider = await createUser();
    const other = await createOrg(outsider, "Plats B");
    const vo = await viewerFor(outsider, other);
    await startSharingFor(vo, { consent: true });
    await reportLocationFor(vo, fix(59.3, 18.0, NOW), NOW);
  });

  it("utan godkännande sparas ingen plats, och man ser inga andra", async () => {
    const v = await viewerFor(owner, orgId);
    expect(await reportLocationFor(v, fix(57.7, 11.9, NOW), NOW)).toEqual({ sharing: false });
    await expect(startSharingFor(v, { consent: false })).rejects.toBeInstanceOf(PlatsSetupError);
    const view = await loadPlatsFor(v);
    expect(view.sharing).toBe(false);
    expect(view.people).toEqual([]);
    expect(view.others).toEqual([{ userId: mike.id, name: "Mike Larsson", sharing: false }]);
    expect(view.consent).toContain("Mike Larsson");
  });

  it("när bara jag delar ser jag mig själv; Mike syns först när han godkänt", async () => {
    const vw = await viewerFor(owner, orgId);
    await startSharingFor(vw, { consent: true });
    expect(await reportLocationFor(vw, fix(57.87, 11.98, NOW, 15), NOW)).toEqual({ sharing: true });
    let view = await loadPlatsFor(vw);
    expect(view.people.map((p) => [p.me, p.speedKmh, p.headingDeg])).toEqual([[true, 54, 90]]);

    // Mike har inte godkänt: hans plats sparas inte, och han ser inte mig.
    const vm = await viewerFor(mike, orgId);
    expect(await reportLocationFor(vm, fix(57.7, 11.97, NOW), NOW)).toEqual({ sharing: false });
    expect((await loadPlatsFor(vm)).people).toEqual([]);

    await startSharingFor(vm, { consent: true });
    await reportLocationFor(vm, fix(57.7, 11.97, NOW), NOW);
    view = await loadPlatsFor(vw);
    expect(view.people.map((p) => [p.name, p.me])).toEqual(
      expect.arrayContaining([
        ["Mike Larsson", false],
        [expect.any(String), true],
      ]),
    );
    expect(view.people).toHaveLength(2);
    expect((await loadPlatsFor(vm)).people).toHaveLength(2);

    const [consent] = await rows<{ consent_text: string }>(
      db(),
      sql`select consent_text from private.location_sharing where user_id = ${mike.id}::uuid`,
    );
    expect(consent!.consent_text).toContain("Jag godkänner att");
  });

  it("en äldre plats skriver inte över en nyare; för täta platser sparas inte", async () => {
    const vm = await viewerFor(mike, orgId);
    await reportLocationFor(vm, fix(1, 1, later(-60)), later(10));
    await reportLocationFor(vm, fix(2, 2, later(1)), later(1));
    await reportLocationFor(vm, fix(57.71, 11.98, later(20)), later(20));
    const [row] = await rows<{ latitude: number }>(
      db(),
      sql`select latitude from private.member_locations where user_id = ${mike.id}::uuid`,
    );
    expect(Number(row!.latitude)).toBe(57.71);
  });

  it("läsare och påfyllare kan inte dela; en nedgraderad syns inte", async () => {
    for (const role of ["viewer", "refiller"] as const) {
      const u = await createMember(orgId, role);
      await expect(startSharingFor(await viewerFor(u, orgId), { consent: true })).rejects.toThrow();
    }
    await asPostgres((tx) =>
      tx.execute(
        sql`update public.memberships set role = 'refiller'
             where organization_id = ${orgId}::uuid and user_id = ${mike.id}::uuid`,
      ),
    );
    try {
      const view = await loadPlatsFor(await viewerFor(owner, orgId));
      expect(view.people.map((p) => p.me)).toEqual([true]);
    } finally {
      await asPostgres((tx) =>
        tx.execute(
          sql`update public.memberships set role = 'owner'
               where organization_id = ${orgId}::uuid and user_id = ${mike.id}::uuid`,
        ),
      );
    }
  });

  it("inte i en demo", async () => {
    await asPostgres((tx) =>
      tx.execute(sql`update public.organizations set is_demo = true where id = ${orgId}::uuid`),
    );
    try {
      const v = await viewerFor(owner, orgId);
      await expect(startSharingFor(v, { consent: true })).rejects.toBeInstanceOf(PlatsSetupError);
      expect(await reportLocationFor(v, fix(1, 1, later(60)), later(60))).toEqual({
        sharing: false,
      });
    } finally {
      await asPostgres((tx) =>
        tx.execute(sql`update public.organizations set is_demo = false where id = ${orgId}::uuid`),
      );
    }
  });

  it("sluta dela raderar godkännandet och platsen; då ser man inte heller de andra", async () => {
    const vm = await viewerFor(mike, orgId);
    await stopSharingFor(vm);
    const left = await rows<{ n: number }>(
      db(),
      sql`select (select count(*) from private.member_locations where user_id = ${mike.id}::uuid)
               + (select count(*) from private.location_sharing where user_id = ${mike.id}::uuid)
               as n`,
    );
    expect(Number(left[0]!.n)).toBe(0);
    expect((await loadPlatsFor(vm)).people).toEqual([]);
    expect(await reportLocationFor(vm, fix(1, 1, later(90)), later(90))).toEqual({
      sharing: false,
    });
    const view = await loadPlatsFor(await viewerFor(owner, orgId));
    expect(view.people.map((p) => p.me)).toEqual([true]);
    expect(view.others).toEqual([{ userId: mike.id, name: "Mike Larsson", sharing: false }]);
  });
});
