/**
 * Samlad butiksrapport: EN rapport till butiksägaren (bolaget) för alla dess butiker, i
 * stället för en rapport per butik. Rapporten går samma väg som butiksrapporten: utkast,
 * godkännande, PDF och utskick. Mottagarna är bolagets kontakt och e-posten för fakturor.
 *
 * - En rad i reports (store_group_statement, store_owner_id), inte en per butik.
 * - Beloppen per butik är butiksrapportens (samma uträkning), summan är deras summa och
 *   fakturablocket räknar momsen på summan.
 * - Eget datum över ett månadsskifte gäller hela vägen.
 * - En ny version ersätter bara samma ägares rapport.
 * - Butiksportalen ser den aldrig; läsaren och påfyllaren skapar den inte.
 *
 * Fixturen är butiksportalens (A1 och A2 med order i mars 2025). Allt är påhittat.
 */

import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";

import { renderReportEmail } from "@/emails/report-email";
import { LocalFileStore } from "@/import/file-store";
import { listOrganizationsFor } from "@/server/access";
import { OutboxMailer } from "@/server/mail/report-mailer";
import {
  approveReportFor,
  createReportFor,
  eligibleRecipients,
  emailPropsFor,
  getReportFor,
  listArchiveFor,
  listRecipientsFor,
  previewReportFor,
  sendReportFor,
  type SendDeps,
  type Viewer,
} from "@/server/reports/service";

import { asUser, db, one, rows, type TestUser } from "./helpers";
import { seedPortalFixture, type PortalFixture } from "./portal-fixture";

let f: PortalFixture;
let ownerId: string;
let otherOwnerId: string;

async function viewerFor(u: TestUser, orgId: string): Promise<Viewer> {
  const user = { userId: u.id, email: u.email };
  const organization = (await listOrganizationsFor(user)).find((o) => o.id === orgId);
  if (!organization) throw new Error("Saknar medlemskap");
  return { user, organization };
}

beforeAll(async () => {
  f = await seedPortalFixture();
  const o = await one<{ id: string }>(
    db(),
    sql`insert into public.store_owners
          (organization_id, legal_name, org_number, contact_name, email, invoice_email,
           street_address, postal_code, city)
        values (${f.a.orgId}::uuid, 'Exempelkiosker Väst AB', '559900-1236', 'Kim Exempel',
                'kim@example.se', 'faktura@example.se', 'Påhittad väg 1', '111 11', 'Stad')
        returning id`,
  );
  ownerId = o.id;
  await db().execute(
    sql`update public.stores set owner_id = ${ownerId}::uuid
        where id in (${f.a.storeId}::uuid, ${f.a2.storeId}::uuid)`,
  );
  // En annan ägare utan butiker i organisationen.
  const other = await one<{ id: string }>(
    db(),
    sql`insert into public.store_owners (organization_id, legal_name, org_number)
        values (${f.a.orgId}::uuid, 'Annat Bolag AB', '559900-1244') returning id`,
  );
  otherOwnerId = other.id;
}, 120_000);

describe("en samlad rapport till butiksägaren", () => {
  it("en rapport för båda butikerna, med butiksrapporternas belopp", async () => {
    const owner = await viewerFor(f.a.owner, f.a.orgId);
    const before = await one<{ n: number }>(
      db(),
      sql`select count(*)::int as n from public.reports where organization_id = ${f.a.orgId}::uuid`,
    );
    const id = await createReportFor(owner, {
      type: "samlad",
      month: "2025-03",
      ownerId,
      greeting: "Tack för i månaden!",
    });
    const after = await one<{ n: number }>(
      db(),
      sql`select count(*)::int as n from public.reports where organization_id = ${f.a.orgId}::uuid`,
    );
    expect(after.n).toBe(before.n + 1);
    const row = await one<{ kind: string; store_id: string | null; store_owner_id: string }>(
      db(),
      sql`select kind::text as kind, store_id, store_owner_id from public.reports
          where id = ${id}::uuid`,
    );
    expect(row).toEqual({ kind: "store_group_statement", store_id: null, store_owner_id: ownerId });

    const report = await getReportFor(owner, id);
    if (report.snapshot.type !== "samlad") throw new Error("fel typ");
    const s = report.snapshot;
    expect(report.ownerName).toBe("Exempelkiosker Väst AB");
    expect(s.report.company).toMatchObject({
      name: "Exempelkiosker Väst AB",
      orgNumber: "559900-1236",
      address: "Påhittad väg 1, 111 11 Stad",
      email: "kim@example.se",
      invoiceEmail: "faktura@example.se",
    });
    expect(s.stores.map((x) => x.store.id).sort()).toEqual([f.a.storeId, f.a2.storeId].sort());

    // Samma belopp som butikernas egna rapporter.
    for (const store of s.stores) {
      const own = await previewReportFor(owner, {
        type: "butik",
        month: "2025-03",
        storeId: store.store.id,
      });
      if (own.type !== "butik") throw new Error("fel typ");
      expect(store.report.compensation).toEqual(own.report.compensation);
      expect(store.report.sales).toEqual(own.report.sales);
    }
    const sum = s.stores.reduce((n, x) => n + x.report.compensation.totalOre, 0);
    expect(sum).toBeGreaterThan(0);
    expect(s.report.totals.compensationOre).toBe(sum);
    expect(s.report.invoice.rows[0]).toMatchObject({ amountOre: sum });

    // Aldrig 33 %, styckkostnader, mål eller uppgjort i rapporten.
    expect(JSON.stringify(s)).not.toMatch(/33 %|uppgjort|unitCost|"target/i);
  });

  it("mottagarna är bolagets kontakt och e-posten för fakturor", async () => {
    const owner = await viewerFor(f.a.owner, f.a.orgId);
    const recipients = await listRecipientsFor(owner);
    const group = recipients.filter((r) => r.kind === "store_group");
    expect(group.map((r) => r.email).sort()).toEqual(["faktura@example.se", "kim@example.se"]);
    expect(group.every((r) => r.storeOwnerId === ownerId)).toBe(true);
    // En ny version skapar inga dubbletter.
    await createReportFor(owner, { type: "samlad", month: "2025-03", ownerId });
    const again = (await listRecipientsFor(owner)).filter((r) => r.kind === "store_group");
    expect(again).toHaveLength(2);
  });

  it("utkast, godkännande och utskick som butiksrapporten", async () => {
    const owner = await viewerFor(f.a.owner, f.a.orgId);
    const id = await createReportFor(owner, { type: "samlad", month: "2025-03", ownerId });
    await approveReportFor(owner, id);
    const report = await getReportFor(owner, id);
    expect(report.status).toBe("approved");
    const recipients = await listRecipientsFor(owner);
    const eligible = eligibleRecipients(report.snapshot, recipients);
    expect(eligible.map((r) => r.email).sort()).toEqual(["faktura@example.se", "kim@example.se"]);

    const store = new LocalFileStore(await mkdtemp(path.join(tmpdir(), "bl-reports-")));
    const deps: SendDeps = {
      mailer: new OutboxMailer(await mkdtemp(path.join(tmpdir(), "bl-outbox-"))),
      store,
      render: async () => new TextEncoder().encode("%PDF-1.4 samlad"),
      renderEmails: async (rid, ids, followText) => {
        const r = await getReportFor(owner, rid);
        const list = (await listRecipientsFor(owner)).filter((x) => ids.includes(x.id));
        return Object.fromEntries(
          list.map((x) => [
            x.id,
            {
              html: renderReportEmail(
                emailPropsFor(r, x, {
                  followText,
                  reportUrl: `https://app.test/rapport/${rid}`,
                  attachments: [],
                }),
              ).html,
            },
          ]),
        );
      },
      reportUrl: (rid) => `https://app.test/rapport/${rid}`,
    };
    const result = await sendReportFor(
      owner,
      { reportId: id, recipientIds: eligible.map((r) => r.id) },
      deps,
    );
    expect(result).toMatchObject({ sent: 2, failed: [] });
    expect((await getReportFor(owner, id)).status).toBe("sent");
    // Ämnet nämner bolaget.
    const props = emailPropsFor(report, eligible[0]!, {
      followText: null,
      reportUrl: "https://app.test/x",
      attachments: [],
    });
    expect(props.subject).toBe("Samlad butiksrapport mars 2025 · Exempelkiosker Väst AB");
  });

  it("eget datum över ett månadsskifte gäller hela rapporten", async () => {
    const owner = await viewerFor(f.a.owner, f.a.orgId);
    const period = { start: "2025-03-12", end: "2025-04-03" };
    const id = await createReportFor(owner, {
      type: "samlad",
      month: "2025-03",
      period,
      ownerId,
    });
    const report = await getReportFor(owner, id);
    expect(report.period).toEqual(period);
    if (report.snapshot.type !== "samlad") throw new Error("fel typ");
    expect(report.snapshot.report.period).toEqual(period);
    expect(report.snapshot.stores.every((x) => x.report.period.start === "2025-03-12")).toBe(true);
  });

  it("bara de valda butikerna; en ny version ersätter bara samma ägares rapport", async () => {
    const owner = await viewerFor(f.a.owner, f.a.orgId);
    const id = await createReportFor(owner, {
      type: "samlad",
      month: "2025-03",
      period: { start: "2025-03-02", end: "2025-03-30" },
      ownerId,
      storeIds: [f.a2.storeId, f.b.storeId],
    });
    const report = await getReportFor(owner, id);
    if (report.snapshot.type !== "samlad") throw new Error("fel typ");
    expect(report.snapshot.stores.map((x) => x.store.id)).toEqual([f.a2.storeId]);
    // Ägaren utan butiker får ingen rapport.
    await expect(
      createReportFor(owner, { type: "samlad", month: "2025-03", ownerId: otherOwnerId }),
    ).rejects.toThrow("Ingen av butiksägarens butiker hade en automat under månaden.");
    const archive = await listArchiveFor(owner);
    expect(archive.find((r) => r.id === id)?.status).toBe("draft");
  });

  it("läsaren och påfyllaren skapar den inte, och butiksportalen ser den aldrig", async () => {
    for (const u of [f.viewerA, f.refillerA]) {
      await expect(
        createReportFor(await viewerFor(u, f.a.orgId), {
          type: "samlad",
          month: "2025-03",
          ownerId,
        }),
      ).rejects.toThrow();
    }
    const groupIds = await rows<{ id: string }>(
      db(),
      sql`select id from public.reports where kind = 'store_group_statement'
          and organization_id = ${f.a.orgId}::uuid`,
    );
    expect(groupIds.length).toBeGreaterThan(0);
    for (const [user, storeId] of [
      [f.storeA1, f.a.storeId],
      [f.storeA2, f.a2.storeId],
    ] as const) {
      const seen = await asUser(user, (tx) =>
        rows<{ report_id: string }>(
          tx,
          sql`select report_id from public.portal_reports(${storeId}::uuid)`,
        ),
      );
      expect(seen.some((r) => groupIds.some((g) => g.id === r.report_id))).toBe(false);
      for (const g of groupIds) {
        await expect(
          asUser(user, (tx) =>
            rows(tx, sql`select * from public.portal_report(${storeId}::uuid, ${g.id}::uuid)`),
          ),
        ).rejects.toThrow();
      }
      // Butiksanvändaren läser inte reports direkt.
      const direct = await asUser(user, (tx) =>
        rows<{ id: string }>(
          tx,
          sql`select id from public.reports where kind = 'store_group_statement'`,
        ),
      );
      expect(direct).toEqual([]);
    }
  });
});
