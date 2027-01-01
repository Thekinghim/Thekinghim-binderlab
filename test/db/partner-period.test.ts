/**
 * "Hitta period" till partnern (src/server/payouts/partner-period.ts): slutdagen där partnerns
 * del ligger närmast beloppet, och samma belopp som "Vem pengarna är till" för dagarna.
 */

import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";

import { AuthorizationError, listOrganizationsFor } from "@/server/access";
import {
  loadDocumentPartiesFor,
  loadPartnerDaysFor,
  loadPartnerPeriodFor,
  saveDocumentPartiesFor,
} from "@/server/payouts/partner-period";
import { loadPeriodSplitFor } from "@/server/payouts/period-split";
import { savePartnerAgreementFor } from "@/server/payouts/service";

import { periodText, profitRows } from "@/app/(app)/pengar/utbetalningar/period/text";

import { asPostgres, createMember } from "./helpers";
import { seedMoneyFixture, type MoneyFixture } from "./pengar-fixture";

const NOW = new Date("2026-11-15T10:00:00Z");
let f: MoneyFixture;

const partnerOre = async (end: string) =>
  (await loadPeriodSplitFor(f.owner, { start: "2026-10-01", end }, NOW)).rows.find(
    (r) => r.kind === "partner",
  )!.amountOre;
const find = async (targetOre: number, start = "2026-10-01") => {
  const r = await loadPartnerPeriodFor(f.owner, { start, targetOre }, NOW);
  if (!r.ok) throw new Error(r.reason);
  return r.period;
};

beforeAll(async () => {
  f = await seedMoneyFixture("Hitta period");
});

describe("Hitta period", () => {
  it("utan avtal: säger det", async () => {
    expect(
      await loadPartnerPeriodFor(f.owner, { start: "2026-10-01", targetOre: 1000 }, NOW),
    ).toEqual({ ok: false, reason: "no_agreement" });
  });

  it("dagen närmast beloppet, med samma belopp som fördelningen", async () => {
    await savePartnerAgreementFor(
      f.owner,
      {
        partnerName: "Partner Test",
        reimburseCost: true,
        profitSharePercent: 50,
        validFrom: "2026-01-01",
      },
      NOW,
    );
    const [d5, d6, d20] = [
      await partnerOre("2026-10-05"),
      await partnerOre("2026-10-06"),
      await partnerOre("2026-10-20"),
    ];
    expect(d5).toBeGreaterThan(0);
    expect(d6).toBeGreaterThan(d5);
    expect(d20).toBeGreaterThan(d6);
    expect(await find(d5 + 1)).toMatchObject({ end: "2026-10-05", amountOre: d5, short: false });
    const p = await find(d6 - 1);
    expect(p).toMatchObject({ end: "2026-10-06", amountOre: d6, partnerName: "Partner Test" });
    expect(p.around.map((a) => a.end)).toEqual(["2026-10-05", "2026-10-06", "2026-10-07"]);
    expect(p.reimbOre + p.profitShareOre).toBe(p.amountOre);
    expect(p.titles.reduce((a, t) => a + (t.costOre ?? 0), 0)).toBe(p.reimbOre);
    expect(p.machines.reduce((a, m) => a + m.soldOre, 0)).toBe(p.soldOre);
    // Försäljningen minus raderna är vinsten som delas.
    expect(profitRows(p).reduce((a, r) => a + r.ore, 0)).toBe(p.profitOre);
    expect(p).toMatchObject({ paidPayouts: [], advancePaidOre: 0, lossOre: 0, reimburses: true });
    expect(periodText(p)).toContain("1 oktober till 6 oktober 2026");
  });

  it("det partnern redan fått i förskott syns, men inte återbetalda utlägg", async () => {
    await asPostgres((tx) =>
      tx.execute(sql`insert into public.partner_advances
        (organization_id, kind, title, amount_ore, happened_on, due_on, paid_ore, paid_on)
        values (${f.orgId}, 'request', 'Varor', 5000, '2026-10-01', '2026-10-10', 5000, '2026-10-10'),
               (${f.orgId}, 'outlay', 'Utlägg', 7000, '2026-10-01', null, 7000, '2026-10-10')`),
    );
    const p = await find(10_000);
    expect(p.advancePaidOre).toBe(5000);
    expect(periodText(p)).toContain("i förskott");
  });

  it("underlaget: packen, automaterna och bolagen stämmer med perioden", async () => {
    const p = await find(99_999_999);
    const days = (await loadPartnerDaysFor(f.owner, { start: p.start, end: p.end }, NOW))!;
    expect(days.amountOre).toBe(p.amountOre);
    expect(days.document.packs.reduce((a, x) => a + x.sumOre, 0)).toBe(p.reimbOre);
    expect(days.document.machines.reduce((a, x) => a + x.costOre, 0)).toBe(p.reimbOre);
    expect(days.document.stores.reduce((a, x) => a + x.amountOre, 0)).toBe(p.storesOre);
    expect(days.document.packs[0]).toMatchObject({ unitOre: 4000, from: null, to: null });
    // Ny prisdag mitt i perioden: två rader med sina dagar.
    await asPostgres((tx) =>
      tx.execute(sql`insert into public.purchase_prices
        (organization_id, title_id, unit_cost_ore, valid_from)
        values (${f.orgId}, ${f.titleId}, 4000, '2026-10-06'),
               (${f.orgId}, ${f.titleId}, 3000, '2026-10-10')`),
    );
    const split = (await loadPartnerDaysFor(f.owner, { start: p.start, end: p.end }, NOW))!;
    expect(split.document.packs.map((x) => [x.unitOre, x.from, x.to])).toEqual([
      [4000, "2026-10-01", "2026-10-09"],
      [3000, "2026-10-10", p.end],
    ]);
    expect(split.document.packs.reduce((a, x) => a + x.sumOre, 0)).toBe(split.reimbOre);
    // Framtida dagar och baklänges: nej.
    expect(
      await loadPartnerDaysFor(f.owner, { start: "2026-11-01", end: "2026-11-15" }, NOW),
    ).toBeNull();
    expect(
      await loadPartnerDaysFor(f.owner, { start: "2026-10-09", end: "2026-10-01" }, NOW),
    ).toBeNull();
  });

  it("bolagen sparas och följer med till ett nytt avtal", async () => {
    expect(await loadDocumentPartiesFor(f.owner)).toMatchObject({
      from: "",
      saved: false,
    });
    await saveDocumentPartiesFor(f.owner, { from: " Partner  AB ", to: "Vi AB" });
    await savePartnerAgreementFor(
      f.owner,
      {
        partnerName: "Partner Test",
        reimburseCost: true,
        profitSharePercent: 50,
        validFrom: "2026-01-01",
      },
      NOW,
    );
    expect(await loadDocumentPartiesFor(f.owner)).toEqual({
      from: "Partner AB",
      to: "Vi AB",
      saved: true,
    });
    await expect(saveDocumentPartiesFor(f.owner, { from: "", to: "x" })).rejects.toThrow();
  });

  it("startdagen före avtalet: säger det", async () => {
    expect(
      await loadPartnerPeriodFor(f.owner, { start: "2025-12-20", targetOre: 1000 }, NOW),
    ).toEqual({ ok: false, reason: "no_agreement" });
  });

  it("räcker inte dagarna: allt som sålts, och det sägs", async () => {
    expect(await find(99_999_999)).toMatchObject({ end: "2026-10-20", short: true });
  });

  it("startdagen i dag: inga hela dagar", async () => {
    expect(
      await loadPartnerPeriodFor(f.owner, { start: "2026-11-15", targetOre: 1000 }, NOW),
    ).toEqual({ ok: false, reason: "no_days" });
  });

  it("bara ägare och admin", async () => {
    for (const role of ["viewer", "refiller"] as const) {
      const u = await createMember(f.orgId, role);
      const user = { userId: u.id, email: u.email };
      const organization = (await listOrganizationsFor(user)).find((o) => o.id === f.orgId)!;
      await expect(
        loadPartnerPeriodFor({ user, organization }, { start: "2026-10-01", targetOre: 1 }, NOW),
      ).rejects.toBeInstanceOf(AuthorizationError);
      await expect(
        loadPartnerDaysFor({ user, organization }, { start: "2026-10-01", end: "2026-10-02" }, NOW),
      ).rejects.toBeInstanceOf(AuthorizationError);
      await expect(loadDocumentPartiesFor({ user, organization })).rejects.toBeInstanceOf(
        AuthorizationError,
      );
      await expect(
        saveDocumentPartiesFor({ user, organization }, { from: "a", to: "b" }),
      ).rejects.toBeInstanceOf(AuthorizationError);
    }
  });
});
