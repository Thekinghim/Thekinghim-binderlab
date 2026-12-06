/**
 * Butiksrapport med eget datum över ett månadsskifte (felet 2026-12-06: ägaren skrev in
 * 14 nov.–6 dec. men fick rapporten för november). Den inskrivna perioden är rapportens
 * period hela vägen: raden i reports, rubriken, försäljningen och fakturablocket.
 *
 * En betalning för en egen period som bara delvis gäller rapportens dagar (1–14 mars i en
 * rapport för 14 mars–5 april) räknas av med butikens andel för de gemensamma dagarna
 * (14 mars), räknad med samma uträkning, aldrig med rapportens belopp för hela månaden.
 *
 * Fixturen är butiksportalens (A2: provision 15 % och hyra 500 kr i månaden, order 12–14
 * mars 2025). Allt är påhittat.
 */

import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";

import { asStoreBasis, invoiceRows, paymentNotes } from "@/reports";
import { listOrganizationsFor } from "@/server/access";
import {
  createReportFor,
  getReportFor,
  previewReportFor,
  type Viewer,
} from "@/server/reports/service";

import { db, type TestUser } from "./helpers";
import { seedPortalFixture, type PortalFixture } from "./portal-fixture";

let f: PortalFixture;

async function viewerFor(u: TestUser, orgId: string): Promise<Viewer> {
  const user = { userId: u.id, email: u.email };
  const organization = (await listOrganizationsFor(user)).find((o) => o.id === orgId);
  if (!organization) throw new Error("Saknar medlemskap");
  return { user, organization };
}

const PERIOD = { start: "2025-03-14", end: "2025-04-05" };

beforeAll(async () => {
  f = await seedPortalFixture();
  // 50 kr betalt 20 mars för 1–14 mars.
  await db().execute(
    sql`insert into public.store_payments
          (organization_id, store_id, paid_on, amount_ore, period_start, period_end, parts)
        values (${f.a.orgId}::uuid, ${f.a2.storeId}::uuid, '2025-03-20', 5000,
                '2025-03-01', '2025-03-14',
                '[{"month":"2025-03","start":"2025-03-01","end":"2025-03-14","amountOre":5000}]'::jsonb)`,
  );
}, 120_000);

describe("butiksrapport för 14 mars–5 april", () => {
  it("sparas med den inskrivna perioden, inte månaden", async () => {
    const owner = await viewerFor(f.a.owner, f.a.orgId);
    const id = await createReportFor(owner, {
      type: "butik",
      month: "2025-03",
      period: PERIOD,
      storeId: f.a2.storeId,
    });
    const report = await getReportFor(owner, id);
    expect(report.period).toEqual(PERIOD);
    expect(report.custom).toBe(true);
    if (report.snapshot.type !== "butik") throw new Error("fel typ");
    expect(report.snapshot.period).toEqual(PERIOD);
    expect(report.snapshot.report.period).toEqual(PERIOD);
  });

  it("räknar bara av andelen för 14 mars av betalningen för 1–14 mars", async () => {
    const owner = await viewerFor(f.a.owner, f.a.orgId);
    const snapshot = await previewReportFor(owner, {
      type: "butik",
      month: "2025-03",
      period: PERIOD,
      storeId: f.a2.storeId,
    });
    const day = await previewReportFor(owner, {
      type: "butik",
      month: "2025-03",
      period: { start: "2025-03-14", end: "2025-03-14" },
      storeId: f.a2.storeId,
    });
    if (snapshot.type !== "butik" || day.type !== "butik") throw new Error("fel typ");
    const dayShare = day.report.compensation.totalOre;
    expect(dayShare).toBeGreaterThan(0);
    expect(dayShare).toBeLessThan(5000);
    const basis = asStoreBasis(snapshot.report.basis)!;
    expect(basis.payments).toEqual([
      expect.objectContaining({ start: "2025-03-01", end: "2025-03-14", overlapOre: dayShare }),
    ]);
    const paid = invoiceRows(basis, snapshot.report).filter((r) => r.key.startsWith("paid-"));
    expect(paid.map((r) => r.amountOre)).toEqual([dayShare]);
    expect(paymentNotes(basis, snapshot.report).join(" ")).toContain("för 14 mars 2025");
  });
});
