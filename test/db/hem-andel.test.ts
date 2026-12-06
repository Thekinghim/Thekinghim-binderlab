/**
 * Hem: vyknappen Före andel / Efter andel ("Visa butikernas andel") sparas på personen
 * (profiles.store_share_view, 20270105000600_vyval_andel.sql), så att datorn och telefonen
 * visar samma marginal. Mot testdatabasen:
 *
 * - ägare, admin och läsare sparar sitt eget val; påfyllaren nekas och får aldrig något läst
 * - bara personen själv ändrar sitt val, inte ens ägaren åt någon annan (trigger, 42501)
 * - kontexten bär valet för ekonomirollerna och null för påfyllaren
 */

import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";

import { loadContextFor } from "@/server/data/core/loaders";
import {
  loadStoreShareChoiceFor,
  saveStoreShareChoiceFor,
  STORE_SHARE_PREF_MESSAGES,
} from "@/server/store-share/pref";

import { viewerFor } from "./assistent-fixture";
import {
  asUser,
  attempt,
  createMember,
  db,
  one,
  seedTenantFixture,
  type TenantFixture,
  type TestUser,
} from "./helpers";

let F: TenantFixture;
let admin: TestUser;
let viewer: TestUser;
let refiller: TestUser;

beforeAll(async () => {
  F = await seedTenantFixture();
  admin = await createMember(F.orgId, "admin");
  viewer = await createMember(F.orgId, "viewer");
  refiller = await createMember(F.orgId, "refiller");
});

const choiceOf = async (u: TestUser) =>
  (
    await one<{ on: boolean | null }>(
      db(),
      sql`select store_share_view as on from public.profiles
          where organization_id = ${F.orgId}::uuid and user_id = ${u.id}::uuid`,
    )
  ).on;

describe("vyknappen sparas på personen (alla enheter)", () => {
  it("inget valt från början; ägare, admin och läsare sparar sitt eget val", async () => {
    for (const u of [F.owner, admin, viewer]) {
      const v = await viewerFor(u, F.orgId);
      expect(await loadStoreShareChoiceFor(v)).toBeNull();
      expect(await saveStoreShareChoiceFor(v, true)).toEqual({ ok: true, on: true });
      expect(await loadStoreShareChoiceFor(v)).toBe(true);
      expect(await saveStoreShareChoiceFor(v, false)).toEqual({ ok: true, on: false });
      expect(await choiceOf(u)).toBe(false);
    }
  });

  it("påfyllaren nekas och får inget val tillbaka", async () => {
    const v = await viewerFor(refiller, F.orgId);
    expect(await saveStoreShareChoiceFor(v, true)).toEqual({
      ok: false,
      error: STORE_SHARE_PREF_MESSAGES.forbidden,
    });
    expect(await choiceOf(refiller)).toBeNull();
    expect(await loadStoreShareChoiceFor(v)).toBeNull();
  });

  it("kontexten bär valet för ekonomirollerna, aldrig för påfyllaren", async () => {
    const owner = await viewerFor(F.owner, F.orgId);
    await saveStoreShareChoiceFor(owner, true);
    const ctx = await loadContextFor(owner, [owner.organization]);
    expect(ctx.storeShareView).toBe(true);
    // Påfyllarens rad satt direkt som systemet: syns ändå aldrig i hennes kontext.
    await db().execute(
      sql`update public.profiles set store_share_view = true
          where organization_id = ${F.orgId}::uuid and user_id = ${refiller.id}::uuid`,
    );
    const r = await viewerFor(refiller, F.orgId);
    expect((await loadContextFor(r, [r.organization])).storeShareView).toBeNull();
  });

  it("bara personen själv ändrar sitt val, inte ens ägaren åt någon annan", async () => {
    await saveStoreShareChoiceFor(await viewerFor(viewer, F.orgId), false);
    for (const value of [sql`true`, sql`null`]) {
      const res = await asUser(F.owner, (tx) =>
        attempt(tx, (sp) =>
          sp.execute(
            sql`update public.profiles set store_share_view = ${value}
                where organization_id = ${F.orgId}::uuid and user_id = ${viewer.id}::uuid`,
          ),
        ),
      );
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("42501");
    }
    expect(await choiceOf(viewer)).toBe(false);
    // Namnet får ägaren fortfarande ändra.
    const name = await asUser(F.owner, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`update public.profiles set display_name = 'Läsaren'
              where organization_id = ${F.orgId}::uuid and user_id = ${viewer.id}::uuid`,
        ),
      ),
    );
    expect(name.ok).toBe(true);
    // Den egna raden direkt under RLS: går.
    const own = await asUser(viewer, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`update public.profiles set store_share_view = true
              where organization_id = ${F.orgId}::uuid and user_id = ${viewer.id}::uuid`,
        ),
      ),
    );
    expect(own.ok).toBe(true);
    expect(await choiceOf(viewer)).toBe(true);
  });
  it("en annan organisation varken läser eller ändrar valet", async () => {
    const other = await seedTenantFixture();
    await saveStoreShareChoiceFor(await viewerFor(F.owner, F.orgId), true);
    const seen = await asUser(other.owner, (tx) =>
      tx.execute(
        sql`select store_share_view from public.profiles
            where organization_id = ${F.orgId}::uuid`,
      ),
    );
    expect(Array.from(seen)).toHaveLength(0);
    const res = await asUser(other.owner, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`update public.profiles set store_share_view = false
              where organization_id = ${F.orgId}::uuid and user_id = ${F.owner.id}::uuid`,
        ),
      ),
    );
    // RLS: raden syns inte, inget ändras (eller nekas).
    if (res.ok) expect(await choiceOf(F.owner)).toBe(true);
    expect(await choiceOf(F.owner)).toBe(true);
    // Den andra organisationens egna val påverkar inte den här.
    await saveStoreShareChoiceFor(await viewerFor(other.owner, other.orgId), false);
    expect(await choiceOf(F.owner)).toBe(true);
  });
});
