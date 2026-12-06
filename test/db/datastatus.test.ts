/**
 * Datastatus (ett svar överallt): skalets synkläge (loadSyncInfoFor) och bannern på sidorna
 * (awishFreshnessFor) bygger på samma fakta och samma regel som vakten. Mot testdatabasen;
 * källans "senast hämtat" skrivs i cursor som synken gör (ingen riktig Awish).
 *
 * - 45 min utan hämtning (schemat kör inte): skalet säger "stale", bannern syns, samma tid.
 * - Awish svarar med fel tre gånger i rad: "failed" ("Awish svarar inte").
 * - Hämtat för 3 min sedan: ok, ingen banner.
 * - Lagrets lästid (stockAt) följer med för Lager och Automater, också för påfyllaren.
 */

import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { listOrganizationsFor } from "../../src/server/access";
import { loadSyncInfoFor, type Viewer } from "../../src/server/data/core/loaders";
import { awishFreshnessFor, loadAwishFreshnessFor } from "../../src/server/monitoring/watch";

import {
  createMember,
  db,
  one,
  seedTenantFixture,
  type TenantFixture,
  type TestUser,
} from "./helpers";

vi.mock("server-only", () => ({}));

const MIN = 60_000;
const NOW = new Date(Math.floor(Date.now() / MIN) * MIN);
const ago = (m: number) => new Date(NOW.getTime() - m * MIN).toISOString();

let fx: TenantFixture;
let owner: Viewer;
let refiller: Viewer;
let sourceId: string;

async function viewerFor(u: TestUser, orgId: string): Promise<Viewer> {
  const user = { userId: u.id, email: u.email };
  const organization = (await listOrganizationsFor(user)).find((o) => o.id === orgId);
  if (!organization) throw new Error("Saknar medlemskap");
  return { user, organization };
}

/** Källans läge som synken skriver det (cursor och last_synced_at). */
async function setRun(o: { successMin: number; runMin: number; ok: boolean; failures?: number }) {
  const success = ago(o.successMin);
  const run = ago(o.runMin);
  const cursor = JSON.stringify({
    lastSuccessAt: success,
    ...(o.failures ? { failures: o.failures } : {}),
    lastRun: { at: run, ok: o.ok, message: o.ok ? null : "Awish svarade med ett internt fel." },
  });
  await db().execute(
    sql`update public.data_sources
        set cursor = ${cursor}, last_synced_at = ${success}::timestamptz
        where id = ${sourceId}::uuid`,
  );
}

beforeAll(async () => {
  fx = await seedTenantFixture();
  owner = await viewerFor(fx.owner, fx.orgId);
  refiller = await viewerFor(await createMember(fx.orgId, "refiller"), fx.orgId);
  // En schemalagd Awish-källa (Open API) som kopplades för en månad sedan.
  const src = await one<{ id: string }>(
    db(),
    sql`insert into public.data_sources
          (organization_id, provider, name, status, secret_ref, created_at)
        values (${fx.orgId}::uuid, 'awish_grpc', 'Awish', 'active', ${fx.orgId + "/awish_grpc:test"},
                ${ago(60 * 24 * 30)}::timestamptz)
        returning id::text as id`,
  );
  sourceId = src.id;
  await db().execute(
    sql`insert into public.source_machines
          (organization_id, data_source_id, external_id, external_name, machine_id)
        values (${fx.orgId}::uuid, ${sourceId}::uuid, 'AW-B3', 'Automat 1', ${fx.machineId}::uuid)`,
  );
  await db().execute(
    sql`update public.stock_locations set awish_synced_at = ${ago(185)}::timestamptz
        where id = ${fx.machineLocationId}::uuid`,
  );
});

describe("skalet och bannern säger samma sak", () => {
  it("45 min utan hämtning: stale i skalet, bannern syns, samma tid", async () => {
    await setRun({ successMin: 45, runMin: 45, ok: true });
    const sync = await loadSyncInfoFor(owner, NOW);
    expect(sync).toMatchObject({ state: "stale", fetchedAt: ago(45) });
    const f = await awishFreshnessFor(db(), fx.orgId, NOW);
    expect(f.banner).toMatch(/^Försäljningen är inte uppdaterad sedan \d\d:\d\d\./);
  });

  it("Awish svarar med fel tre gånger i rad: failed", async () => {
    await setRun({ successMin: 20, runMin: 1, ok: false, failures: 3 });
    expect(await loadSyncInfoFor(owner, NOW)).toMatchObject({ state: "failed" });
    expect((await awishFreshnessFor(db(), fx.orgId, NOW)).banner).not.toBeNull();
  });

  it("hämtat för 3 min sedan: ok och ingen banner", async () => {
    await setRun({ successMin: 3, runMin: 3, ok: true });
    expect(await loadSyncInfoFor(owner, NOW)).toMatchObject({ state: "ok", fetchedAt: ago(3) });
    expect((await awishFreshnessFor(db(), fx.orgId, NOW)).banner).toBeNull();
  });

  it("påfyllaren får inget synkläge (datakällor är inte deras)", async () => {
    expect(await loadSyncInfoFor(refiller, NOW)).toBeNull();
  });
});

describe("lagrets lästid för Lager och Automater", () => {
  it("den automat som lästes längst sedan, också för påfyllaren (utan banner)", async () => {
    await setRun({ successMin: 45, runMin: 45, ok: true });
    const f = await loadAwishFreshnessFor(refiller, NOW);
    expect(f?.stockAt).toBe(ago(185));
    expect(f?.banner).toBeNull();
  });
});

describe("orderlistan laddas upp medan Awish står still", () => {
  it("syncedAt följer uppladdningen (Vinst i dag räknar till den), stämpeln följer Awish", async () => {
    await setRun({ successMin: 45, runMin: 45, ok: true });
    const csv = await one<{ id: string }>(
      db(),
      sql`insert into public.data_sources (organization_id, provider, name, status, last_synced_at)
          values (${fx.orgId}::uuid, 'awish_csv', 'Orderlista', 'active', ${ago(5)}::timestamptz)
          returning id::text as id`,
    );
    try {
      const sync = await loadSyncInfoFor(owner, NOW);
      // Läget och tiden som visas: Awish (samma som bannern "inte uppdaterad sedan …").
      expect(sync).toMatchObject({ state: "stale", fetchedAt: ago(45) });
      // Datan är komplett till uppladdningen: "Vinst i dag" och rapporterna räknar dit.
      expect(sync?.syncedAt).toBe(ago(5));
    } finally {
      await db().execute(
        sql`update public.data_sources set archived_at = now() where id = ${csv.id}::uuid`,
      );
    }
  });
});
