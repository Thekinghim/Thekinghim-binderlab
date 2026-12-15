/**
 * Utbetalningar utan uträkning: en utbetalning som sparas på Ekonomi ("Vad betalade Nayax?")
 * räknas direkt (förr först när Utbetalningar öppnades eller i nattens jobb), och en
 * utbetalning som inte går att räkna syns på sidan och ger ett larm som stängs när felet är
 * borta.
 *
 * Fixturen (pengar-fixture.ts): två butiker, försäljning i september och oktober 2026.
 */

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { Tx } from "@/db/client";
import type { OrganizationMembership, SessionUser } from "@/server/access";

const session = vi.hoisted(() => ({
  current: null as null | { user: SessionUser; organization: OrganizationMembership },
}));

vi.mock("@/server/session", async () => {
  const access = await import("@/server/access");
  const who = () => {
    if (!session.current) throw new Error("Ingen inloggad i testet.");
    return session.current;
  };
  return {
    AuthorizationError: access.AuthorizationError,
    getSessionUser: async () => session.current?.user ?? null,
    requireUser: async () => who().user,
    getActiveOrganization: async () => who().organization,
    withUserDb: <T>(fn: (tx: Tx) => Promise<T>) => access.withUserDbFor(who().user, fn),
    requireRole: async (organizationId: string, roles: readonly string[]) => {
      const user = who().user;
      const role = await access.requireRoleFor(user, organizationId, roles as never);
      return { user, role };
    },
  };
});
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined, getAll: () => [], set: () => {} }),
}));
vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
  unstable_noStore: vi.fn(),
  unstable_cache: <T>(fn: T) => fn,
}));

import { addManualPayoutFor, archivePayoutFor } from "@/server/accounting/service";
import { BEFORE_LOCKED_MESSAGE } from "@/server/payouts/allocate";
import { allocationAlarmKey } from "@/server/payouts/alarm";
import { markPaidFor, undoPaidFor } from "@/server/payouts/pay";
import {
  loadPayoutsPageFor,
  recomputeAfterPayoutChangeFor,
  registerPayoutFor,
  runPayoutJob,
} from "@/server/payouts/service";

import { createMember, db, rows } from "./helpers";
import { seedMoneyFixture, type MoneyFixture } from "./pengar-fixture";

const NOW = new Date("2026-11-15T10:00:00Z");
const TODAY = "2026-11-15";
const noAi = { summaryWriter: null } as const;

let f: MoneyFixture;

beforeAll(async () => {
  f = await seedMoneyFixture("Exempelbutiken");
});

afterAll(() => {
  session.current = null;
});

async function allocationsOf(payoutId: string) {
  return rows<{ id: string }>(
    db(),
    sql`select id from public.payout_allocations
        where organization_id = ${f.orgId} and payout_id = ${payoutId} and superseded_at is null`,
  );
}

async function alarms() {
  return rows<{
    status: string;
    kind: string;
    title: string;
    message: string;
    occurrences: number;
  }>(
    db(),
    sql`select status, kind, title, message, occurrences from public.alerts
        where organization_id = ${f.orgId} and incident_key = ${allocationAlarmKey(f.orgId)}
        order by triggered_at`,
  );
}

describe("utbetalningar utan uträkning", () => {
  let oct: string;
  let sept: string;
  let paid: Awaited<ReturnType<typeof markPaidFor>>["refs"];

  it("en utbetalning inskriven på Ekonomi räknas direkt, inte först när sidan öppnas", async () => {
    const saved = await addManualPayoutFor(
      f.owner,
      {
        period: { start: "2026-10-01", end: "2026-10-31" },
        amountOre: 50_000,
        paidOn: "2026-11-02",
      },
      TODAY,
    );
    oct = saved.id;
    // Utan omräkningen efteråt fanns ingen uträkning (så stod novemberutbetalningen).
    expect(await allocationsOf(oct)).toHaveLength(0);
    const r = await recomputeAfterPayoutChangeFor(f.owner, NOW);
    expect(r).toMatchObject({ computed: 1, errors: [] });
    expect(await allocationsOf(oct)).toHaveLength(1);
    expect(await alarms()).toEqual([]);
  });

  it("andra roller får ingen omräkning och inget fel", async () => {
    const refiller = await createMember(f.orgId, "refiller");
    const viewer = {
      user: { userId: refiller.id, email: refiller.email },
      organization: { ...f.owner.organization, role: "refiller" as const },
    };
    await expect(recomputeAfterPayoutChangeFor(viewer, NOW)).resolves.toBeNull();
  });

  it("en utbetalning som inte går att räkna syns på sidan och ger ett larm utan belopp", async () => {
    // Oktober låses (en butik betalas), sedan skrivs september in efteråt: den ligger före
    // en låst uträkning och räknas inte (BEFORE_LOCKED_MESSAGE).
    const page = await loadPayoutsPageFor(f.owner, NOW, { payoutId: oct });
    const store = page.payouts[0]!.lines.find((l) => l.kind === "store" && l.amountOre > 0)!;
    paid = (await markPaidFor(f.owner, { lineIds: [store.id], paidOn: "2026-11-14" }, NOW)).refs;
    const saved = await addManualPayoutFor(
      f.owner,
      {
        period: { start: "2026-09-01", end: "2026-09-30" },
        amountOre: 20_000,
        paidOn: "2026-10-02",
      },
      TODAY,
    );
    sept = saved.id;
    const r = await recomputeAfterPayoutChangeFor(f.owner, NOW);
    expect(r!.errors).toEqual([{ payoutId: sept, message: BEFORE_LOCKED_MESSAGE }]);
    expect(await allocationsOf(sept)).toHaveLength(0);

    const shown = await loadPayoutsPageFor(f.owner, NOW);
    expect(shown.recompute.errors.map((e) => e.payoutId)).toEqual([sept]);
    expect(shown.payouts.some((p) => p.id === sept && p.allocation === null)).toBe(true);

    const open = await alarms();
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({
      status: "open",
      kind: "job_failed",
      title: "En utbetalning från Nayax kunde inte räknas",
    });
    // Två omräkningar (efter sparandet och när sidan öppnades): samma larm, uppräknat.
    expect(open[0]!.occurrences).toBe(2);
    // Larmen syns för fler roller: inga kronor och inte felets text.
    expect(`${open[0]!.title} ${open[0]!.message}`).not.toMatch(/kr\b|\d/);
  });

  it("nattens jobb håller larmet öppet så länge felet finns", async () => {
    const r = await runPayoutJob(db(), NOW, { organizationIds: [f.orgId], writer: null });
    expect(r.errors).toBeGreaterThanOrEqual(1);
    const open = await alarms();
    expect(open).toHaveLength(1);
    expect(open[0]!.status).toBe("open");
    expect(open[0]!.occurrences).toBe(3);
  });

  it("larmet stängs när felet är rättat och allt går att räkna", async () => {
    // Den senare (oktober) betalas tillbaka och arkiveras: september går att räkna.
    await undoPaidFor(f.owner, paid, NOW);
    await archivePayoutFor(f.owner, { id: oct, note: "Fel belopp" });
    const r = await recomputeAfterPayoutChangeFor(f.owner, NOW);
    expect(r!.errors).toEqual([]);
    expect(await allocationsOf(sept)).toHaveLength(1);
    const all = await alarms();
    expect(all.map((a) => a.status)).toEqual(["closed"]);
    expect((await loadPayoutsPageFor(f.owner, NOW)).recompute.errors).toEqual([]);
  });

  it("en ny utbetalning via Utbetalningar räknas som förut", async () => {
    const r = await registerPayoutFor(
      f.owner,
      {
        paidOn: "2026-11-10",
        amountOre: 1_000,
        period: { start: "2026-11-01", end: "2026-11-07" },
      },
      NOW,
      noAi,
    );
    expect(await allocationsOf(r.payoutId)).toHaveLength(1);
  });
});
