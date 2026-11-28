/**
 * Åtgärder med bekräftelse (src/server/assistant/actions-service.ts): förslaget löses upp
 * ur databasen, bekräftelsen kör exakt de id:n som visades, en gång; dubbeltryck, utgångna
 * förslag, andra användare och nedgraderade användare gör ingenting; awish_pris ändrar aldrig
 * något; påminnelser hamnar i Att göra och pushas en gång.
 */

import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";

import {
  cancelActionFor,
  confirmActionFor,
  decidedActionsFor,
  proposeActionFor,
} from "@/server/assistant/actions-service";
import { claimRemindersToPush } from "@/server/assistant/reminders";
import { toolContextFor } from "@/server/assistant/service";
import { proposeActionTool } from "@/server/assistant/tools/actions";
import { loadTodoStateFor } from "@/server/data/core/loaders";

import { asPostgres, db, rows } from "./helpers";
import { seedV2Fixture, V2_NOW, type V2Fixture } from "./assistent-v2-fixture";

let fx: V2Fixture;

beforeAll(async () => {
  fx = await seedV2Fixture();
});

async function testFlags(ids: readonly string[]) {
  return asPostgres((tx) =>
    rows<{ id: string; test: boolean }>(
      tx,
      sql`select id::text as id, test_purchase_at is not null as test from public.orders
          where id = any(${`{${ids.join(",")}}`}::uuid[]) order by id`,
    ),
  );
}

describe("åtgärder", () => {
  it("testköp: förslaget visar exakt de order som bekräftelsen markerar, en gång", async () => {
    const owner = await fx.viewerOf(fx.owner);
    const conversationId = "00000000-0000-4000-8000-000000000001";
    const proposal = await proposeActionFor(
      owner,
      conversationId,
      {
        typ: "testkop_markera",
        awish_namn: "goods",
        belopp_kr: 1,
        fran: "2026-11-27",
        till: "2026-11-27",
      },
      V2_NOW,
    );
    expect(proposal.summary).toMatch(/^Markera 3 order som testköp/);
    expect(proposal.preview).toHaveLength(3);
    expect((await testFlags(fx.goodsOrderIds)).every((r) => !r.test)).toBe(true);

    const first = await confirmActionFor(owner, proposal.id, { now: V2_NOW });
    expect(first).toEqual({ ok: true, message: "3 order markerade som testköp." });
    expect((await testFlags(fx.goodsOrderIds)).every((r) => r.test)).toBe(true);

    // Dubbeltryck: ingenting händer.
    const again = await confirmActionFor(owner, proposal.id, { now: V2_NOW });
    expect(again).toMatchObject({ ok: false, reason: "done" });
    // Utfallet följer med i nästa fråga i samtalet.
    expect(await decidedActionsFor(owner, conversationId, null)).toEqual([
      expect.stringMatching(/^Åtgärden "Markera 3 order som testköp.*" är utförd: 3 order/),
    ]);
  });

  it("ett utgånget förslag nekas", async () => {
    const owner = await fx.viewerOf(fx.owner);
    const proposal = await proposeActionFor(
      owner,
      null,
      { typ: "paminnelse", text: "Kolla priserna", datum: "2027-01-10", klockslag: "20:00" },
      V2_NOW,
    );
    await asPostgres((tx) =>
      tx.execute(sql`update public.assistant_actions set expires_at = now() - interval '1 minute'
                     where id = ${proposal.id}::uuid`),
    );
    expect(await confirmActionFor(owner, proposal.id)).toMatchObject({
      ok: false,
      reason: "expired",
    });
  });

  it("en annan användare kan inte bekräfta, och en nedgraderad användare inte heller", async () => {
    const owner = await fx.viewerOf(fx.owner);
    const admin = await fx.viewerOf(fx.admin);
    const ownersProposal = await proposeActionFor(
      owner,
      null,
      { typ: "paminnelse", text: "Ägarens påminnelse", datum: "2027-01-10", klockslag: "08:00" },
      V2_NOW,
    );
    expect(await confirmActionFor(admin, ownersProposal.id)).toMatchObject({
      ok: false,
      reason: "not-found",
    });
    expect(await cancelActionFor(admin, ownersProposal.id)).toBe(false);

    const adminsProposal = await proposeActionFor(
      admin,
      null,
      { typ: "paminnelse", text: "Adminens påminnelse", datum: "2027-01-10", klockslag: "08:00" },
      V2_NOW,
    );
    await asPostgres((tx) =>
      tx.execute(sql`update public.memberships set role = 'viewer'
                     where organization_id = ${fx.orgId}::uuid and user_id = ${fx.admin.id}::uuid`),
    );
    try {
      const downgraded = await fx.viewerOf(fx.admin);
      expect(await confirmActionFor(downgraded, adminsProposal.id)).toMatchObject({
        ok: false,
        reason: "forbidden",
      });
      // Inte heller direkt i databasen (claim kräver ägare eller admin nu).
      const claimed = await db().transaction(async (tx) => {
        await tx.execute(
          sql`select set_config('request.jwt.claims', ${JSON.stringify({ sub: fx.admin.id, role: "authenticated" })}, true), set_config('role', 'authenticated', true)`,
        );
        return rows(
          tx,
          sql`select * from private.claim_assistant_action(${adminsProposal.id}::uuid)`,
        );
      });
      expect(claimed).toEqual([]);
    } finally {
      await asPostgres((tx) =>
        tx.execute(sql`update public.memberships set role = 'admin'
                       where organization_id = ${fx.orgId}::uuid and user_id = ${fx.admin.id}::uuid`),
      );
    }
  });

  it("läsare, påfyllare och demo får inga förslag", async () => {
    const viewer = await fx.viewerOf(fx.viewer);
    await expect(
      proposeActionFor(viewer, null, {
        typ: "paminnelse",
        text: "x x",
        datum: "2027-01-10",
        klockslag: "08:00",
      }),
    ).rejects.toThrow();
    const demo = await fx.viewerOf(fx.demoOwner, fx.demoOrgId);
    await expect(
      proposeActionFor(demo, null, {
        typ: "paminnelse",
        text: "x x",
        datum: "2027-01-10",
        klockslag: "08:00",
      }),
    ).rejects.toThrow(/demo/i);
  });

  it("awish_pris ger bara en knapp till sidan och sparar inget förslag", async () => {
    const owner = await fx.viewerOf(fx.owner);
    const ctx = { ...toolContextFor(owner, "owner", V2_NOW), demo: false };
    const before = await asPostgres((tx) =>
      rows<{ n: number }>(
        tx,
        sql`select count(*)::int as n from public.assistant_actions where organization_id = ${fx.orgId}::uuid`,
      ),
    );
    const out = await proposeActionTool.run(
      ctx,
      proposeActionTool.input.parse({ typ: "awish_pris", titel: "Kortpack A", pris_kr: 69 }),
    );
    expect(out.proposal).toBeUndefined();
    expect(out.actions?.[0]?.href).toBe(`/inkopspriser?titel=${fx.titles.A}`);
    const after = await asPostgres((tx) =>
      rows<{ n: number }>(
        tx,
        sql`select count(*)::int as n from public.assistant_actions where organization_id = ${fx.orgId}::uuid`,
      ),
    );
    expect(after[0]!.n).toBe(before[0]!.n);
  });

  it("inköpspris: en varning kräver ett andra tryck, sedan sparas priset", async () => {
    const owner = await fx.viewerOf(fx.owner);
    const proposal = await proposeActionFor(
      owner,
      null,
      { typ: "inkopspris", titel_id: fx.titles.B, inkop_kr: 233 },
      V2_NOW,
    );
    expect(proposal.warning).toMatch(/mer/);
    expect(await confirmActionFor(owner, proposal.id, { now: V2_NOW })).toMatchObject({
      ok: false,
      reason: "warning",
    });
    expect(
      await confirmActionFor(owner, proposal.id, { now: V2_NOW, acknowledged: true }),
    ).toMatchObject({
      ok: true,
    });
    const prices = await asPostgres((tx) =>
      rows<{ ore: number }>(
        tx,
        sql`select unit_cost_ore::int as ore from public.purchase_prices
            where title_id = ${fx.titles.B}::uuid order by valid_from desc limit 1`,
      ),
    );
    expect(prices[0]!.ore).toBe(23_300);
  });

  it("påminnelse: hamnar i Att göra när tiden passerat och pushas en gång", async () => {
    const owner = await fx.viewerOf(fx.owner);
    const proposal = await proposeActionFor(
      owner,
      null,
      {
        typ: "paminnelse",
        text: "Ändra tillbaka priserna",
        datum: "2027-01-10",
        klockslag: "20:00",
      },
      V2_NOW,
    );
    expect(proposal.summary).toMatch(/20:00/);
    expect(await confirmActionFor(owner, proposal.id)).toMatchObject({ ok: true });
    const [row] = await asPostgres((tx) =>
      rows<{ due: string }>(
        tx,
        sql`select to_char(due_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI') as due from public.reminders
            where organization_id = ${fx.orgId}::uuid and text = 'Ändra tillbaka priserna'`,
      ),
    );
    expect(row!.due).toBe("2027-01-10T19:00");

    const before = await loadTodoStateFor(owner, new Date("2027-01-10T18:00:00Z"));
    expect(before.items.some((i) => i.kind === "reminder")).toBe(false);
    const after = await loadTodoStateFor(owner, new Date("2027-01-10T19:05:00Z"));
    expect(after.items.find((i) => i.kind === "reminder")?.title).toBe("Ändra tillbaka priserna");

    const at = new Date("2027-01-10T19:05:00Z");
    const first = await db().transaction((tx) => claimRemindersToPush(tx, at));
    expect(first.map((r) => r.text)).toContain("Ändra tillbaka priserna");
    const second = await db().transaction((tx) => claimRemindersToPush(tx, at));
    expect(second.map((r) => r.text)).not.toContain("Ändra tillbaka priserna");
  });
});
