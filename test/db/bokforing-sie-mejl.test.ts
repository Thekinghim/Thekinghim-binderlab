/**
 * Bokföring: månadens SIE-fil mejlas av sig själv (20270109000200_bokforing_sie_mejl.sql,
 * src/server/bokforing/sie-mail.ts), mot testdatabasen och med en låtsasbrevlåda.
 *
 * - Jobbet mejlar förra månadens fil en gång, markerar månaden som skickad, och en andra
 *   körning skickar ingenting.
 * - Månader före startmånaden, preliminära paket och månader som redan markerats som
 *   skickade för hand mejlas inte.
 * - Går utskicket fel står raden som misslyckad och skickas inte igen av sig själv;
 *   "Skicka igen" skickar. En fil som är mejlad skickas aldrig igen.
 * - Bara ägare och admin sparar adressen och skickar; klientroller kan inte skriva läget.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { getServiceDb } from "../../src/db/client";
import * as s from "../../src/db/schema";
import { LocalFileStore } from "../../src/import/file-store";
import { AuthorizationError, listOrganizationsFor } from "../../src/server/access";
import { DEFAULT_PLAN } from "../../src/server/bokforing/plan";
import {
  loadBokforingFor,
  markMonthSentFor,
  saveBokforingSettingsFor,
  saveSieMailFor,
} from "../../src/server/bokforing/service";
import type { OrgRef } from "../../src/server/bokforing/service";
import { mailSieForMonth, sendSieNowFor } from "../../src/server/bokforing/sie-mail";
import {
  ensureStoredPackage,
  runBokforingForAll,
  type PackageDeps,
} from "../../src/server/bokforing/stored";
import type { Mailer, OutgoingMail } from "../../src/server/mail/report-mailer";
import type { Viewer } from "../../src/server/data/core/loaders";

import {
  asUser,
  createMember,
  createOrg,
  createUser,
  one,
  uniqueSuffix,
  type TestUser,
} from "./helpers";

vi.mock("server-only", () => ({}));

const TODAY = "2026-11-03";
const NOW = new Date("2026-11-03T08:00:00Z");

async function viewerFor(u: TestUser, orgId: string): Promise<Viewer> {
  const user = { userId: u.id, email: u.email };
  const organization = (await listOrganizationsFor(user)).find((o) => o.id === orgId);
  if (!organization) throw new Error("Saknar medlemskap");
  return { user, organization };
}

let dir: string;
let deps: PackageDeps;
let receipts: LocalFileStore;
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "binderlab-bokforing-sie-"));
  receipts = new LocalFileStore(path.join(dir, "receipts"));
  deps = {
    db: getServiceDb(),
    receipts,
    packages: new LocalFileStore(path.join(dir, "packages")),
    renderPdf: null,
  };
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

interface Org {
  orgId: string;
  owner: TestUser;
  ownerV: Viewer;
  viewer: TestUser;
  viewerV: Viewer;
  refiller: TestUser;
  refillerV: Viewer;
  ids: {
    storeId: string;
    dataSourceId: string;
    sourceMachineId: string;
    machineId: string;
    titleId: string;
    importId: string;
  };
}

/** Organisation med butik (provision 10 %), automat, titel (inköpspris 20 kr) och en källa. */
async function seedOrg(): Promise<Org> {
  const owner = await createUser(`agare-${uniqueSuffix()}@test.binderlab.se`);
  const orgId = await createOrg(owner, `Paket ${uniqueSuffix()}`);
  const ids = await asUser(owner, async (tx) => {
    const org = { organizationId: orgId };
    const [store] = await tx
      .insert(s.stores)
      .values({ ...org, name: "Butik Ett" })
      .returning();
    await tx
      .insert(s.storeAgreements)
      .values({ ...org, storeId: store!.id, validFrom: "2025-01-01", commissionBp: 1000 });
    const [machine] = await tx
      .insert(s.machines)
      .values({ ...org, code: "BL-001", name: "Automat 1", activeFrom: "2025-01-01" })
      .returning();
    await tx
      .insert(s.machinePlacements)
      .values({ ...org, machineId: machine!.id, storeId: store!.id, validFrom: "2025-01-01" });
    const [title] = await tx
      .insert(s.titles)
      .values({ ...org, name: "Pokémon 151" })
      .returning();
    await tx
      .insert(s.purchasePrices)
      .values({ ...org, titleId: title!.id, unitCostOre: 2000, validFrom: "2025-01-01" });
    const [source] = await tx
      .insert(s.dataSources)
      .values({
        ...org,
        provider: "awish_csv",
        name: "Awish CSV",
        sourceTimezone: "Europe/Stockholm",
      })
      .returning();
    const [sm] = await tx
      .insert(s.sourceMachines)
      .values({
        ...org,
        dataSourceId: source!.id,
        externalId: "AW-1",
        externalName: "Automat",
        machineId: machine!.id,
      })
      .returning();
    const [imp] = await tx
      .insert(s.imports)
      .values({
        ...org,
        dataSourceId: source!.id,
        trigger: "upload",
        fileName: "orders.csv",
        fileSha256: "b".repeat(64),
        storagePath: `${orgId}/imports/orders.csv`,
        parserVersion: "awish-csv@1",
        status: "succeeded",
      })
      .returning();
    return {
      storeId: store!.id,
      dataSourceId: source!.id,
      sourceMachineId: sm!.id,
      machineId: machine!.id,
      titleId: title!.id,
      importId: imp!.id,
    };
  });
  const viewer = await createMember(orgId, "viewer");
  const refiller = await createMember(orgId, "refiller");
  const ownerV = await viewerFor(owner, orgId);
  await saveBokforingSettingsFor(ownerV, {
    plan: { ...DEFAULT_PLAN },
    series: "A",
    orgNumber: "",
    purchaseBasis: "cost_of_goods",
    openingCarryOre: 0,
  });
  return {
    orgId,
    owner,
    ownerV,
    viewer,
    viewerV: await viewerFor(viewer, orgId),
    refiller,
    refillerV: await viewerFor(refiller, orgId),
    ids,
  };
}

async function addOrders(o: Org, month: string, count: number, titleId = o.ids.titleId) {
  await asUser(o.owner, (tx) =>
    tx.insert(s.orders).values(
      Array.from({ length: count }, (_, i) => ({
        organizationId: o.orgId,
        dataSourceId: o.ids.dataSourceId,
        externalId: `${month}-${i}-${uniqueSuffix()}`,
        rawTitle: "Pokemon 151",
        titleId,
        orderedAt: new Date(`${month}-${String(1 + i).padStart(2, "0")}T10:00:00Z`),
        amountOre: 10_000,
        sourceMachineId: o.ids.sourceMachineId,
        machineId: o.ids.machineId,
        importId: o.ids.importId,
        sourceHash: `h-${uniqueSuffix()}`,
      })),
    ),
  );
}

/** Felet som kastades, eller null. */
const caught = (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => null,
    (e: unknown) => e,
  );

class FakeMailer implements Mailer {
  readonly kind = "outbox" as const;
  readonly sent: OutgoingMail[] = [];
  failures = 0;
  async send(mail: OutgoingMail) {
    if (this.failures > 0) {
      this.failures--;
      throw new Error("Leverantören svarade 500.");
    }
    this.sent.push(mail);
    return { providerMessageId: `fake:${this.sent.length}` };
  }
}

const TO = "bolaget.sie@inbox.example.test";

const run = (o: Org, mailer: Mailer) =>
  runBokforingForAll({
    ...deps,
    now: NOW,
    organizationIds: [o.orgId],
    mailSie: (org, month, today) =>
      mailSieForMonth(org, month, today, { db: deps.db, mailer, attempts: 2 }),
  });

const state = (o: Org, month: string) =>
  one<{ state: string | null; to: string | null; error: string | null }>(
    getServiceDb(),
    sql`
      select sie_mail_state as state, sie_mail_to as "to", sie_mail_error as error
      from public.bookkeeping_packages
      where organization_id = ${o.orgId}::uuid and month = ${`${month}-01`}::date`,
  );

describe("SIE-filen mejlas av sig själv", () => {
  it("utan adress mejlas ingenting", async () => {
    const o = await seedOrg();
    await addOrders(o, "2026-10", 3);
    const mailer = new FakeMailer();
    const r = await run(o, mailer);
    expect(r.organizations).toMatchObject([{ month: "2026-10", status: "created" }]);
    expect(r.organizations[0]!.sieMail).toBeUndefined();
    expect(mailer.sent).toHaveLength(0);
    expect((await state(o, "2026-10")).state).toBeNull();
  });

  it("förra månadens fil mejlas en gång, och månaden står som skickad", async () => {
    const o = await seedOrg();
    await addOrders(o, "2026-10", 3);
    await saveSieMailFor(o.ownerV, { to: TO, fromMonth: "2026-10" });
    const mailer = new FakeMailer();
    const r = await run(o, mailer);
    expect(r.organizations).toMatchObject([{ month: "2026-10", sieMail: "sent" }]);
    expect(mailer.sent).toHaveLength(1);
    const mail = mailer.sent[0]!;
    expect(mail.to).toBe(TO);
    expect(mail.idempotencyKey).toContain(`bokforing-sie:${o.orgId}:2026-10:`);
    expect(mail.attachments).toHaveLength(1);
    expect(mail.attachments![0]!.filename).toBe("verifikation-2026-10.si");
    const sie = Buffer.from(mail.attachments![0]!.content).toString("latin1");
    expect(sie).toContain("#SIETYP 4");
    expect(sie).toContain('#VER "A" "10" 20261031');
    expect(await state(o, "2026-10")).toMatchObject({ state: "sent", to: TO, error: null });
    // Månaden stängs, som när den markeras som skickad för hand.
    const closes = await getServiceDb().execute(sql`
      select to_char(month, 'YYYY-MM') as month, closed_by::text as closed_by,
             snapshot->'app' as app
      from public.period_closes
      where organization_id = ${o.orgId}::uuid and reopened_at is null`);
    expect(Array.from(closes)).toEqual([
      { month: "2026-10", closed_by: o.owner.id, app: { trigger: "bookkeeping_sent", by: "job" } },
    ]);

    const view = await loadBokforingFor(o.ownerV, TODAY);
    expect(view.sieMail).toEqual({ to: TO, fromMonth: "2026-10" });
    const oct = view.months.find((m) => m.month === "2026-10")!;
    expect(oct.status).toBe("sent");
    expect(oct.stored?.sieMail).toMatchObject({ state: "sent", to: TO });

    // En gång till, och med nya order i månaden: inget mer mejlas.
    await run(o, mailer);
    await addOrders(o, "2026-10", 1);
    await run(o, mailer);
    expect(mailer.sent).toHaveLength(1);
  });

  it("månader före startmånaden mejlas aldrig", async () => {
    const o = await seedOrg();
    await addOrders(o, "2026-09", 2);
    await addOrders(o, "2026-10", 2);
    await ensureStoredPackage(o.ownerV.organization, "2026-09", TODAY, deps);
    await saveSieMailFor(o.ownerV, { to: TO, fromMonth: "2026-10" });
    const mailer = new FakeMailer();
    await run(o, mailer);
    expect(mailer.sent.map((m) => m.attachments![0]!.filename)).toEqual([
      "verifikation-2026-10.si",
    ]);
    expect((await state(o, "2026-09")).state).toBeNull();
  });

  it("en månad som redan markerats som skickad för hand mejlas inte", async () => {
    const o = await seedOrg();
    await addOrders(o, "2026-10", 2);
    await saveSieMailFor(o.ownerV, { to: TO, fromMonth: "2026-10" });
    await ensureStoredPackage(o.ownerV.organization, "2026-10", TODAY, deps);
    await markMonthSentFor(o.ownerV, "2026-10", TODAY);
    const mailer = new FakeMailer();
    await run(o, mailer);
    expect(mailer.sent).toHaveLength(0);
    expect((await state(o, "2026-10")).state).toBeNull();
  });

  it("ett preliminärt paket mejlas inte förrän kostnaderna finns", async () => {
    const o = await seedOrg();
    await asUser(o.owner, async (tx) => {
      await tx.execute(
        sql`update public.store_agreements set valid_to = '2026-09-30' where store_id = ${o.ids.storeId}`,
      );
      await tx.execute(sql`insert into public.store_agreements
          (organization_id, store_id, valid_from, commission_base, commission_bp, loss_treatment)
        values (${o.orgId}, ${o.ids.storeId}, '2026-10-01', 'profit_after_costs', 5000, 'zero')`);
    });
    const untitled = await asUser(o.owner, async (tx) => {
      const [t] = await tx
        .insert(s.titles)
        .values({ organizationId: o.orgId, name: `Utan pris ${uniqueSuffix()}` })
        .returning();
      return t!.id;
    });
    await addOrders(o, "2026-10", 2, untitled);
    await saveSieMailFor(o.ownerV, { to: TO, fromMonth: "2026-10" });
    const mailer = new FakeMailer();
    const r = await run(o, mailer);
    expect(r.organizations).toMatchObject([{ packageStatus: "preliminary" }]);
    expect(mailer.sent).toHaveLength(0);
    expect((await state(o, "2026-10")).state).toBeNull();
  });

  it("ett utskick som går fel skickas inte igen av sig själv; Skicka igen skickar", async () => {
    const o = await seedOrg();
    await addOrders(o, "2026-10", 2);
    await saveSieMailFor(o.ownerV, { to: TO, fromMonth: "2026-10" });
    const mailer = new FakeMailer();
    mailer.failures = 2;
    const r = await run(o, mailer);
    expect(r.organizations).toMatchObject([{ sieMail: "failed" }]);
    expect(await state(o, "2026-10")).toMatchObject({
      state: "failed",
      error: "Leverantören svarade 500.",
    });
    await run(o, mailer);
    expect(mailer.sent).toHaveLength(0);

    const opts = {
      db: deps.db,
      mailer,
      ensure: (org: OrgRef, m: string, t: string) =>
        ensureStoredPackage(org, m, t as typeof TODAY, deps),
    };
    // Påfyllaren och läsaren får inte skicka.
    expect(await caught(sendSieNowFor(o.refillerV, "2026-10", TODAY, opts))).toBeInstanceOf(
      AuthorizationError,
    );
    expect(await caught(sendSieNowFor(o.viewerV, "2026-10", TODAY, opts))).toBeInstanceOf(
      AuthorizationError,
    );
    expect(await sendSieNowFor(o.ownerV, "2026-10", TODAY, opts)).toEqual({ to: TO });
    expect(mailer.sent).toHaveLength(1);
    expect((await state(o, "2026-10")).state).toBe("sent");
    // Mejlad: går inte att skicka igen.
    const again = await caught(sendSieNowFor(o.ownerV, "2026-10", TODAY, opts));
    expect(String(again)).toContain("redan mejlad");
    expect(mailer.sent).toHaveLength(1);
  });

  it("två körningar samtidigt skickar ett mejl", async () => {
    const o = await seedOrg();
    await addOrders(o, "2026-10", 2);
    await saveSieMailFor(o.ownerV, { to: TO, fromMonth: "2026-10" });
    await ensureStoredPackage(o.ownerV.organization, "2026-10", TODAY, deps);
    const mailer = new FakeMailer();
    const both = await Promise.all(
      [1, 2].map(() =>
        mailSieForMonth(o.ownerV.organization, "2026-10", TODAY, { db: deps.db, mailer }),
      ),
    );
    expect(both.map((b) => b.outcome).sort()).toEqual(["already", "sent"]);
    expect(mailer.sent).toHaveLength(1);
  });
});

describe("adressen och läget: behörighet", () => {
  it("bara ägare och admin sparar adressen; tom adress stänger av", async () => {
    const o = await seedOrg();
    expect(
      await caught(saveSieMailFor(o.viewerV, { to: TO, fromMonth: "2026-10" })),
    ).toBeInstanceOf(AuthorizationError);
    expect(
      await caught(saveSieMailFor(o.refillerV, { to: TO, fromMonth: "2026-10" })),
    ).toBeInstanceOf(AuthorizationError);
    expect(
      await caught(saveSieMailFor(o.ownerV, { to: "inte en adress", fromMonth: "2026-10" })),
    ).not.toBeNull();
    await saveSieMailFor(o.ownerV, { to: TO, fromMonth: "2026-10" });
    expect((await loadBokforingFor(o.ownerV, TODAY)).sieMail.to).toBe(TO);
    await saveSieMailFor(o.ownerV, { to: "", fromMonth: null });
    expect((await loadBokforingFor(o.ownerV, TODAY)).sieMail).toEqual({
      to: null,
      fromMonth: null,
    });
  });

  it("ingen klientroll kan skriva utskickets läge", async () => {
    const o = await seedOrg();
    await addOrders(o, "2026-10", 2);
    await ensureStoredPackage(o.ownerV.organization, "2026-10", TODAY, deps);
    const r = await caught(
      asUser(o.owner, (tx) =>
        tx.execute(sql`
          update public.bookkeeping_packages set sie_mail_state = 'sent'
          where organization_id = ${o.orgId}::uuid`),
      ),
    );
    expect(r).not.toBeNull();
    expect((await state(o, "2026-10")).state).toBeNull();
  });
});
