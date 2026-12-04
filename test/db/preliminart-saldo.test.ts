/**
 * TILLFÄLLIGT: Preliminärt saldo (20270104000500_preliminart_saldo.sql,
 * src/server/data/core/preliminary-stock.ts) mot testdatabasen:
 *
 * - köp från Nayax ('nayax-bild:…' i "Saknade köp (från saldot)") som en Awish-inventering
 *   har skrivit över räknas; synkens egna saknade köp ('saldo:…'), testköp, ersatta order,
 *   order i andra källor och order före stoppet räknas inte,
 * - ett köp efter senaste inventeringen (saldot har redan dragit det) räknas inte,
 * - en inventering i appen (performed_by satt, source null) nollställer: bara köp efter den,
 *   tills Awish-synken skriver över den med ett annat antal; en påfyllning nollställer inget,
 * - preliminärt = saldot − köpen, minst 0 (withPreliminary),
 * - roller: ägare, admin, påfyllare och läsare får antalen; butik nekas (42501).
 */

import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { loadLagerFor } from "../../src/app/(app)/lager/_lib/data";
import { loadFillDataFor } from "../../src/app/fyll-pa/_lib/data";
import * as s from "../../src/db/schema";
import { withPreliminary } from "../../src/domain/preliminary-stock";
import { PRELIMINARY_STOCK_SINCE } from "../../src/lib/preliminary-stock";
import { listOrganizationsFor } from "../../src/server/access";
import type { Viewer } from "../../src/server/data/core/loaders";
import { queryUnregisteredSales } from "../../src/server/data/core/preliminary-stock";

import {
  asPostgres,
  asUser,
  attempt,
  createMember,
  createOrg,
  createUser,
  db,
  one,
  rows,
  type TestUser,
} from "./helpers";
import { inviteStoreUser } from "./portal-fixture";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => {}, revalidateTag: () => {} }));

async function viewerFor(u: TestUser, orgId: string): Promise<Viewer> {
  const user = { userId: u.id, email: u.email };
  const organization = (await listOrganizationsFor(user)).find((o) => o.id === orgId);
  if (!organization) throw new Error("Saknar medlemskap");
  return { user, organization };
}

const at = (hhmm: string) => `2026-12-04T${hhmm}:00Z`;

describe("Preliminärt saldo", () => {
  let owner: TestUser;
  let orgId: string;
  let locationId: string;
  let machineId: string;
  let t1: string;
  let t2: string;
  let t3: string;
  let t4: string;

  beforeAll(async () => {
    owner = await createUser();
    orgId = await createOrg(owner);
    const [machine] = await asUser(owner, (tx) =>
      tx
        .insert(s.machines)
        .values({
          organizationId: orgId,
          code: "BL-001",
          name: "Butiken",
          activeFrom: "2026-10-01",
        })
        .returning(),
    );
    machineId = machine!.id;
    locationId = (
      await one<{ id: string }>(
        db(),
        sql`select id from public.stock_locations where machine_id = ${machineId}::uuid`,
      )
    ).id;

    await asPostgres(async (tx) => {
      const title = async (name: string) =>
        (
          await one<{ id: string }>(
            tx,
            sql`insert into public.titles (organization_id, name)
                values (${orgId}::uuid, ${name}) returning id`,
          )
        ).id;
      t1 = await title("Surging Sparks");
      t2 = await title("Black Bolt");
      t3 = await title("Prismatic Evolutions");
      t4 = await title("Destined Rivals");
      const source = async (provider: string, name: string) =>
        (
          await one<{ id: string }>(
            tx,
            sql`insert into public.data_sources (organization_id, provider, name, source_timezone)
                values (${orgId}::uuid, ${provider}::public.data_source_provider, ${name},
                        'Europe/Stockholm') returning id`,
          )
        ).id;
      const gap = await source("awish_stock_gap", "Saknade köp (från saldot)");
      const csv = await source("awish_csv", "Awish CSV");

      const count = (titleId: string, q: number, time: string, by: string | null = null) =>
        tx.execute(sql`
          insert into public.stock_events
            (organization_id, location_id, title_id, kind, quantity, occurred_at, performed_by, source)
          values (${orgId}::uuid, ${locationId}::uuid, ${titleId}::uuid, 'count', ${q},
                  ${time}::timestamptz, ${by}::uuid, ${by === null ? "awish" : null})`);
      const order = async (
        sourceId: string,
        externalId: string,
        titleId: string,
        time: string,
        extra: { test?: boolean } = {},
      ) =>
        (
          await one<{ id: string }>(
            tx,
            sql`insert into public.orders
                  (organization_id, data_source_id, external_id, raw_title, title_id, ordered_at,
                   amount_ore, payment_method, machine_id, source_hash, stock_gap_from,
                   test_purchase_at)
                values (${orgId}::uuid, ${sourceId}::uuid, ${externalId}, 'x', ${titleId}::uuid,
                        ${time}::timestamptz, 7900, 'Card', ${machineId}::uuid, md5(${externalId}),
                        ${sourceId === gap ? time : null}::timestamptz,
                        ${extra.test ? time : null}::timestamptz)
                returning id`,
          )
        ).id;

      // Titel 1: Awish 10 före stoppet, sedan köp från Nayax och Awish oförändrade 10.
      await count(t1, 10, at("13:00"));
      await order(gap, "nayax-bild:old", t1, at("12:00")); // före stoppet
      await order(gap, "nayax-bild:1", t1, at("14:00"));
      await order(gap, "nayax-bild:2", t1, at("14:10"));
      await order(gap, "nayax-bild:3", t1, at("13:50"), { test: true }); // testköp
      await order(gap, "nayax-bild:4", t1, at("14:25"));
      await order(gap, "saldo:abc", t1, at("14:30")); // synkens eget saknade köp
      // Awishs riktiga order (annan källa) ersätter nayax-bild:4 (t45_stock_gap_replace).
      await order(csv, "777", t1, at("14:28"));
      await count(t1, 10, at("15:00"));
      await order(gap, "nayax-bild:5", t1, at("16:00")); // efter inventeringen: redan dragen

      // Titel 2: ett köp före en inventering i appen räknas inte, ett efter räknas.
      await count(t2, 5, at("13:00"));
      await order(gap, "nayax-bild:t2-1", t2, at("14:00"));
      await count(t2, 5, at("15:00"));
      await count(t2, 4, at("15:30"), owner.id); // inventering i appen
      await order(gap, "nayax-bild:t2-2", t2, at("15:45"));
      await count(t2, 4, at("16:00"));

      // Titel 3: en påfyllning i appen är ett tillägg (+5), inte en inventering: saldot är
      // fortfarande för högt med köpet före den.
      await count(t3, 10, at("13:00"));
      await order(gap, "nayax-bild:t3-1", t3, at("14:00"));
      await count(t3, 10, at("15:00"));
      await tx.execute(sql`
        insert into public.stock_events
          (organization_id, location_id, title_id, kind, quantity, occurred_at, performed_by)
        values (${orgId}::uuid, ${locationId}::uuid, ${t3}::uuid, 'refill', 5,
                ${at("15:30")}::timestamptz, ${owner.id}::uuid)`);

      // Titel 4: inventering i appen (9) som Awish-synken skriver över med Awish stillastående
      // 10: köpet före inventeringen saknas igen i saldot.
      await count(t4, 10, at("13:00"));
      await order(gap, "nayax-bild:t4-1", t4, at("14:00"));
      await count(t4, 10, at("15:00"));
      await count(t4, 9, at("15:30"), owner.id);
      await count(t4, 10, at("16:00"));
    });
  });

  const gapsAs = (u: TestUser) => asUser(u, (tx) => queryUnregisteredSales(tx, orgId));

  it("räknar bara köpen som Awish inte registrerat och saldot inte dragit", async () => {
    const replaced = await one<{ external_id: string }>(
      db(),
      sql`select external_id from public.orders
          where organization_id = ${orgId}::uuid and replaced_by_order_id is not null`,
    );
    expect(replaced.external_id).toBe("nayax-bild:4");
    const gaps = await gapsAs(owner);
    const by = Object.fromEntries(gaps.map((g) => [g.titleId, g]));
    expect(gaps).toHaveLength(4);
    expect(by[t1]).toEqual({ locationId, titleId: t1, unregistered: 2 });
    expect(by[t2]).toEqual({ locationId, titleId: t2, unregistered: 1 });
    expect(by[t3]).toEqual({ locationId, titleId: t3, unregistered: 1 });
    expect(by[t4]).toEqual({ locationId, titleId: t4, unregistered: 1 });
  });

  it("preliminärt = saldot − köpen", async () => {
    const levels = await rows<{ title_id: string; quantity: number }>(
      db(),
      sql`select title_id::text as title_id, quantity from public.stock_levels
          where location_id = ${locationId}::uuid`,
    );
    const book = Object.fromEntries(levels.map((l) => [l.title_id, l.quantity]));
    // Titel 1: Awish 10, köpet 16:00 efter inventeringen är draget (9). Titel 2: 4.
    expect(book[t1]).toBe(9);
    expect(book[t2]).toBe(4);
    const out = withPreliminary(
      levels.map((l) => ({ locationId, titleId: l.title_id, onHand: l.quantity })),
      await gapsAs(owner),
    );
    const prelim = Object.fromEntries(out.map((r) => [r.titleId, r.onHand]));
    expect(prelim[t1]).toBe(7);
    expect(prelim[t2]).toBe(3);
    // Titel 3: 10 + 5 påfyllda − köpet. Titel 4: Awish 10 − köpet (= inventeringen i appen).
    expect([book[t3], prelim[t3]]).toEqual([15, 14]);
    expect([book[t4], prelim[t4]]).toEqual([10, 9]);
  });

  it("tiden för stoppet styr vilka köp som räknas", async () => {
    const late = await asUser(owner, (tx) =>
      rows<{ unregistered: number }>(
        tx,
        sql`select unregistered from public.preliminary_stock_gaps(${orgId}::uuid,
              ${at("14:05")}::timestamptz) where title_id = ${t1}::uuid`,
      ),
    );
    expect(late.map((r) => r.unregistered)).toEqual([1]);
    expect(PRELIMINARY_STOCK_SINCE <= at("14:00")).toBe(true);
  });

  it("påfyllare, admin och läsare får antalen; butik och andra organisationer nekas", async () => {
    for (const role of ["refiller", "admin", "viewer"] as const) {
      const u = await createMember(orgId, role);
      expect((await gapsAs(u)).length, role).toBe(4);
    }
    const storeRow = await one<{ id: string }>(
      db(),
      sql`insert into public.stores (organization_id, name)
          values (${orgId}::uuid, 'Testbutiken') returning id`,
    );
    const store = await inviteStoreUser(owner, orgId, storeRow.id);
    const denied = await asUser(store, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`select * from public.preliminary_stock_gaps(${orgId}::uuid, now() - interval '1 day')`,
        ),
      ),
    );
    expect(denied.code).toBe("42501");
    const stranger = await createUser();
    await createOrg(stranger);
    const other = await asUser(stranger, (tx) =>
      attempt(tx, (sp) =>
        sp.execute(
          sql`select * from public.preliminary_stock_gaps(${orgId}::uuid, now() - interval '1 day')`,
        ),
      ),
    );
    expect(other.code).toBe("42501");
  });

  it("Fyll på räknar från det preliminära saldot (påfyllaren)", async () => {
    const refiller = await viewerFor(await createMember(orgId, "refiller"), orgId);
    const data = await loadFillDataFor(refiller, new Date(at("19:00")));
    const m = data.machines.find((x) => x.id === machineId)!;
    const r1 = m.rows.find((r) => r.titleId === t1)!;
    const r2 = m.rows.find((r) => r.titleId === t2)!;
    expect([r1.now, r1.unregistered]).toEqual([7, 2]);
    expect([r2.now, r2.unregistered]).toEqual([3, 1]);
  });

  it("Lager visar det preliminära saldot med köpen", async () => {
    const view = await loadLagerFor(
      await viewerFor(owner, orgId),
      {
        period: { start: "2026-12-01", end: "2026-12-04" },
        scope: { storeId: null, machineId: null },
      },
      new Date(at("19:00")),
    );
    const j = view.machines.findIndex((m) => m.id === machineId);
    const cell = (titleId: string) =>
      view.cells[view.titles.findIndex((t) => t.id === titleId)]![j]!;
    expect([cell(t1).onHand, cell(t1).unregistered]).toEqual([7, 2]);
    expect([cell(t2).onHand, cell(t2).unregistered]).toEqual([3, 1]);
  });
});
