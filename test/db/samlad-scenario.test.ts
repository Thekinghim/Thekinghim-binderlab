/**
 * Scenario (granskning 2026-12-06): en butiksägare med tre butiker, försäljning varje dag
 * 14 okt.–6 dec. 2026 och en slutreglerad betalning för 14 okt.–14 nov. per butik
 * (delar per månad och settled_cover, som i drift). Allt räknas med den riktiga
 * serverkoden och rapportsidan renderas. Allt är påhittat.
 */

import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";

import { ReportView } from "@/app/rapport/_components/report-view";
import { asStoreBasis, invoiceRows, paymentNotes } from "@/reports";
import { listOrganizationsFor } from "@/server/access";
import {
  approveReportFor,
  createReportFor,
  getReportFor,
  previewReportFor,
  staleDraftFor,
  type Viewer,
} from "@/server/reports/service";
import { registerPaymentFor } from "@/server/settlements/payments";
import type { StoreSnapshot } from "@/server/reports/snapshot";

import { asPostgres, createOrg, createUser, db, one, uniqueSuffix, type TestUser } from "./helpers";

const NOW = new Date("2026-12-06T13:00:00Z");
let owner: TestUser;
let orgId: string;
let ownerId: string;
const stores: { id: string; name: string }[] = [];

async function viewer(): Promise<Viewer> {
  const user = { userId: owner.id, email: owner.email };
  const organization = (await listOrganizationsFor(user)).find((o) => o.id === orgId)!;
  return { user, organization };
}

function days(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = new Date(`${from}T00:00:00Z`); d <= new Date(`${to}T00:00:00Z`);) {
    out.push(d.toISOString().slice(0, 10));
    d = new Date(d.getTime() + 86_400_000);
  }
  return out;
}

const AMOUNT = [15900, 12900, 9900];

beforeAll(async () => {
  owner = await createUser(`owner-${uniqueSuffix()}@test.binderlab.se`);
  orgId = await createOrg(owner, `Scenario ${uniqueSuffix()}`);
  await asPostgres(async (tx) => {
    const o = await one<{ id: string }>(
      tx,
      sql`insert into public.store_owners
            (organization_id, legal_name, org_number, contact_name, email, invoice_email,
             street_address, postal_code, city)
          values (${orgId}::uuid, 'Påhittade Kiosker AB', '559900-1236', 'Alex Påhitt',
                  'alex@example.se', 'faktura@example.se', 'Låtsasvägen 3', '222 22', 'Byn')
          returning id`,
    );
    ownerId = o.id;
    const title = await one<{ id: string }>(
      tx,
      sql`insert into public.titles (organization_id, name) values (${orgId}, 'Booster') returning id`,
    );
    await tx.execute(
      sql`insert into public.purchase_prices (organization_id, title_id, unit_cost_ore, valid_from)
          values (${orgId}, ${title.id}, 4500, '2026-01-01')`,
    );
    const source = await one<{ id: string }>(
      tx,
      sql`insert into public.data_sources (organization_id, provider, name)
          values (${orgId}, 'awish_csv', 'Awish CSV') returning id`,
    );
    const terms = [
      sql`2000, null, 'net_excl_vat'`,
      sql`5000, null, 'profit_after_costs'`,
      sql`1500, 50000, 'net_excl_vat'`,
    ];
    for (let i = 0; i < 3; i++) {
      const name = `Låtsasbutik ${i + 1}`;
      const s = await one<{ id: string }>(
        tx,
        sql`insert into public.stores (organization_id, name, email, owner_id)
            values (${orgId}, ${name}, ${`butik${i}@example.se`}, ${ownerId}::uuid) returning id`,
      );
      stores.push({ id: s.id, name });
      await tx.execute(
        sql`insert into public.store_agreements
              (organization_id, store_id, valid_from, commission_bp, monthly_rent_ore, commission_base)
            values (${orgId}, ${s.id}, '2026-10-01', ${terms[i]!})`,
      );
      const m = await one<{ id: string }>(
        tx,
        sql`insert into public.machines (organization_id, code, name, active_from)
            values (${orgId}, ${`SC-${i + 1}`}, ${`Automat ${i + 1}`}, '2026-10-01') returning id`,
      );
      await tx.execute(
        sql`insert into public.machine_placements (organization_id, machine_id, store_id, valid_from)
            values (${orgId}, ${m.id}, ${s.id}, '2026-10-01')`,
      );
      for (const d of days("2026-10-14", "2026-12-06")) {
        await tx.execute(
          sql`insert into public.orders (organization_id, data_source_id, external_id, raw_title,
                title_id, ordered_at, amount_ore, machine_id, source_hash)
              values (${orgId}, ${source.id}, ${`${i}-${d}`}, 'Booster', ${title.id},
                      ${`${d}T10:00:00Z`}, ${AMOUNT[i]!}, ${m.id}, ${`h-${i}-${d}`})`,
        );
      }
    }
  });
  const v = await viewer();
  for (const s of stores) {
    await registerPaymentFor(
      v,
      {
        storeId: s.id,
        paidOn: "2026-11-20",
        amountOre: 30000,
        periodStart: "2026-10-14",
        periodEnd: "2026-11-14",
        settledInFull: true,
      },
      null,
      NOW,
    );
  }
}, 180_000);

const CUSTOM = { start: "2026-11-14", end: "2026-12-06" };
const LATER = { start: "2026-11-15", end: "2026-12-06" };
const NOV = { start: "2026-11-01", end: "2026-11-30" };

async function storeSnap(storeId: string, period: { start: string; end: string }) {
  const snap = await previewReportFor(
    await viewer(),
    { type: "butik", month: period.start.slice(0, 7) as `${number}-${number}`, period, storeId },
    NOW,
  );
  if (snap.type !== "butik") throw new Error("fel typ");
  return snap;
}

function paidRows(snap: StoreSnapshot) {
  const basis = asStoreBasis(snap.report.basis)!;
  return invoiceRows(basis, snap.report).filter((r) => r.key.startsWith("paid-"));
}

function text(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;| /g, " ")
    .replace(/\s+/g, " ");
}

function count(hay: string, needle: string): number {
  return hay.split(needle).length - 1;
}

describe("en butik, eget datum", () => {
  it("14 nov.–6 dec.: perioden, försäljningen bara de dagarna och bara 14 nov. räknas av", async () => {
    const v = await viewer();
    for (const [i, s] of stores.entries()) {
      const id = await createReportFor(
        v,
        { type: "butik", month: "2026-11", period: CUSTOM, storeId: s.id },
        NOW,
      );
      const report = await getReportFor(v, id);
      expect(report.period).toEqual(CUSTOM);
      const row = await one<{ period_start: string; period_end: string }>(
        db(),
        sql`select period_start::text, period_end::text from public.reports where id = ${id}::uuid`,
      );
      expect(row).toEqual({ period_start: CUSTOM.start, period_end: CUSTOM.end });
      const snap = report.snapshot as StoreSnapshot;
      expect(snap.report.sales.orders).toBe(23);
      expect(snap.report.sales.revenueOre).toBe(23 * AMOUNT[i]!);
      const day = await storeSnap(s.id, { start: "2026-11-14", end: "2026-11-14" });
      const share = day.report.compensation.totalOre;
      expect(share).toBeGreaterThan(0);
      const rows = invoiceRows(asStoreBasis(snap.report.basis)!, snap.report);
      expect(paidRows(snap).map((r) => r.amountOre)).toEqual([share]);
      expect(paymentNotes(asStoreBasis(snap.report.basis)!, snap.report).join(" ")).toContain(
        "för 14 nov. 2026.",
      );
      const total = rows.find((r) => r.key === "total")!.amountOre;
      expect(rows.at(-1)).toMatchObject({ key: "left", amountOre: total - share });

      const html = renderToStaticMarkup(createElement(ReportView, { snapshot: snap }));
      const t = text(html);
      expect(t).toContain("14 nov.–6 dec. 2026");
      expect(t).not.toMatch(/33 %|uppgjort|styckkostnad|inköpspris/i);

      expect(await staleDraftFor(v, id, NOW)).toBeNull();
      await approveReportFor(v, id, null, NOW);
      expect((await getReportFor(v, id)).period).toEqual(CUSTOM);
    }
  });

  it("15 nov.–6 dec.: inget av betalningen räknas av", async () => {
    for (const [i, s] of stores.entries()) {
      const snap = await storeSnap(s.id, LATER);
      expect(snap.report.period).toEqual(LATER);
      expect(snap.report.sales.orders).toBe(22);
      expect(snap.report.sales.revenueOre).toBe(22 * AMOUNT[i]!);
      expect(paidRows(snap)).toEqual([]);
    }
  });
});

describe("samlad rapport till butiksägaren", () => {
  for (const [label, period] of [
    ["november", NOV],
    ["14 nov.–6 dec.", CUSTOM],
  ] as const) {
    it(`${label}: butikernas siffror, summan och ett fakturablock`, async () => {
      const v = await viewer();
      const custom = period !== NOV;
      const id = await createReportFor(
        v,
        { type: "samlad", month: "2026-11", ownerId, ...(custom ? { period } : {}) },
        NOW,
      );
      const report = await getReportFor(v, id);
      expect(report.period).toEqual(period);
      if (report.snapshot.type !== "samlad") throw new Error("fel typ");
      const g = report.snapshot;
      expect(g.stores).toHaveLength(3);
      let comp = 0;
      let revenue = 0;
      const paid: number[] = [];
      for (const part of g.stores) {
        const own = await storeSnap(part.store.id, period);
        expect(part.report.compensation).toEqual(own.report.compensation);
        expect(part.report.sales).toEqual(own.report.sales);
        expect(part.report.period).toEqual(period);
        comp += own.report.compensation.totalOre;
        revenue += own.report.sales.revenueOre;
        paid.push(...paidRows(own).map((r) => r.amountOre));
      }
      expect(g.report.totals.compensationOre).toBe(comp);
      expect(g.report.totals.revenueOre).toBe(revenue);
      const rows = g.report.invoice.rows;
      expect(rows[0]).toMatchObject({ key: "amount", amountOre: comp });
      const vat = rows.find((r) => r.key === "vat")!.amountOre;
      expect(vat).toBe(Math.round(comp * 0.25));
      const total = rows.find((r) => r.key === "total")!.amountOre;
      expect(total).toBe(comp + vat);
      const groupPaid = rows.filter((r) => r.key.includes("-paid-"));
      expect(groupPaid.map((r) => r.amountOre)).toEqual(paid);
      expect(paid).toHaveLength(3);
      const paidSum = paid.reduce((n, x) => n + x, 0);
      expect(rows.at(-1)).toMatchObject({ key: "left", amountOre: total - paidSum });

      const t = text(renderToStaticMarkup(createElement(ReportView, { snapshot: g })));
      expect(t).toContain("Påhittade Kiosker AB");
      expect(t).toContain("559900-1236");
      expect(t).toContain(custom ? "14 nov.–6 dec. 2026" : "november 2026");
      for (const s of stores) expect(t).toContain(s.name);
      expect(count(t, "Kvar att betala")).toBe(1);
      expect(count(t, "Att fakturera")).toBe(1);
      expect(t).not.toMatch(/33 %|uppgjort|styckkostnad|inköpspris/i);

      // Ett dokument: ett sidhuvud, löpande sidnummer, ett avsnitt per butik.
      const html = renderToStaticMarkup(createElement(ReportView, { snapshot: g }));
      expect(count(html, "data-report-header")).toBe(1);
      expect(t).toContain("Sida 4 av 4");
      expect(t).not.toContain("Sida 1 av 1");
      for (const [i, s] of g.stores.entries())
        expect(t).toContain(`Butik ${i + 1} av 3 · ${s.store.name}`);
      expect(count(t, "Ersättningen betalas av")).toBe(1);
      // Avtalsformen är inte vald: dokumentet säger inget om det, granskningen varnar.
      expect(t).not.toContain("Avtal saknas i underlaget");
      expect(report.agreementMissingStores?.map((x) => x.name).sort()).toEqual(
        stores.map((x) => x.name).sort(),
      );

      // Godkännandet: utkastet är aktuellt (perioden slutar i dag) och godkänns med perioden.
      expect(await staleDraftFor(v, id, NOW)).toBeNull();
      await approveReportFor(v, id, null, NOW);
      const approved = await getReportFor(v, id);
      expect(approved.status).toBe("approved");
      expect(approved.period).toEqual(period);
    });
  }
});
