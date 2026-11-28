/**
 * sql_fraga (src/server/assistant/tools/sql.ts): ägaren ser sin organisation och bara den;
 * skrivningar som tar sig förbi kodspärren nekas av READ ONLY; tidsgränsen stoppar en lång
 * fråga; radtaket; påfyllare, läsare och demo har inte verktyget och loopen kör det aldrig åt
 * dem.
 */

import { randomUUID } from "node:crypto";

import { beforeAll, describe, expect, it } from "vitest";

import { runToolDirect } from "@/server/assistant/loop";
import { toolContextFor } from "@/server/assistant/service";
import { toolsForRole, ToolInputError } from "@/server/assistant/tools";
import { executeReadOnly, sqlTool } from "@/server/assistant/tools/sql";

import { sessionUser } from "./assistent-fixture";
import { seedV2Fixture, V2_NOW, type V2Fixture } from "./assistent-v2-fixture";

let fx: V2Fixture;

beforeAll(async () => {
  fx = await seedV2Fixture();
});

async function ownerCtx() {
  const viewer = await fx.viewerOf(fx.owner);
  return { ...toolContextFor(viewer, "owner", V2_NOW), demo: false };
}

describe("sql_fraga", () => {
  it("ägaren får sina rader med kolumner och antal", async () => {
    const ctx = await ownerCtx();
    const out = await sqlTool.run(ctx, {
      sql: "select automat_kod, count(*)::int as antal, sum(belopp_kr) as intakt_kr from orders where not ar_testkop and datum = '2026-11-28' group by 1 order by 1",
      syfte: "Order i dag per automat",
    });
    const data = out.data as {
      kolumner: string[];
      rader: Array<Record<string, unknown>>;
      antal: number;
    };
    expect(data.kolumner).toEqual(["automat_kod", "antal", "intakt_kr"]);
    expect(data.rader.map((r) => r.automat_kod)).toEqual(["BL-T01", "BL-T02", "BL-T03", "BL-T04"]);
    expect(data.antal).toBe(4);
  });

  it("en annan organisations data syns aldrig", async () => {
    const ctx = await ownerCtx();
    const out = await sqlTool.run(ctx, {
      sql: "select count(*)::int as n, count(distinct organization_id)::int as orgs from orders",
      syfte: "Alla order",
    });
    const [row] = (out.data as { rader: Array<{ n: number; orgs: number }> }).rader;
    expect(row!.orgs).toBe(1);
    const other = await sqlTool.run(ctx, {
      sql: "select count(*)::int as n from orders where titel = 'Annans pack'",
      syfte: "Annans",
    });
    expect((other.data as { rader: Array<{ n: number }> }).rader[0]!.n).toBe(0);
  });

  it("kodspärren nekar skrivning och andra scheman med ett fel modellen kan läsa", async () => {
    const ctx = await ownerCtx();
    await expect(
      sqlTool.run(ctx, { sql: "delete from orders", syfte: "Radera" }),
    ).rejects.toBeInstanceOf(ToolInputError);
    await expect(
      sqlTool.run(ctx, { sql: "select * from public.orders", syfte: "Direkt" }),
    ).rejects.toThrow(/public/);
  });

  it("en skrivning förbi kodspärren nekas av READ ONLY", async () => {
    await expect(
      executeReadOnly(
        sessionUser(fx.owner),
        // En security definer-funktion som skriver: READ ONLY gäller även den.
        "select private.cancel_assistant_action(gen_random_uuid())",
        { timeZone: "Europe/Stockholm" },
      ),
    ).rejects.toThrow(/Bara läsning|read-only|skriva/i);
  });

  it("tidsgränsen stoppar en lång fråga", async () => {
    await expect(
      executeReadOnly(sessionUser(fx.owner), "select pg_sleep(2)", {
        timeZone: "Europe/Stockholm",
        timeoutMs: 200,
      }),
    ).rejects.toThrow(/för lång tid/);
  });

  it("radtaket: högst 200 rader, kortat markeras", async () => {
    const out = await executeReadOnly(sessionUser(fx.owner), "select order_id from orders", {
      timeZone: "Europe/Stockholm",
    });
    expect(out.antal).toBe(200);
    expect(out.kortat).toBe(true);
  });

  it("påfyllare, läsare och demo har inte verktyget, och loopen kör det inte åt dem", async () => {
    expect(toolsForRole("refiller").map((t) => t.name)).not.toContain("sql_fraga");
    expect(toolsForRole("viewer").map((t) => t.name)).not.toContain("sql_fraga");
    expect(toolsForRole("owner", { demo: true }).map((t) => t.name)).not.toContain("sql_fraga");
    expect(toolsForRole("owner").map((t) => t.name)).toContain("sql_fraga");
    const viewerViewer = await fx.viewerOf(fx.viewer);
    const ctx = toolContextFor(viewerViewer, "viewer", V2_NOW);
    const record = await runToolDirect(
      { tools: toolsForRole("owner"), ctx },
      "sql_fraga",
      { sql: "select count(*) from orders", syfte: "Test" },
      randomUUID(),
    );
    expect(record.ok).toBe(false);
    expect(record.summary).toMatch(/finns inte för din roll/);
    const demoViewer = await fx.viewerOf(fx.demoOwner, fx.demoOrgId);
    const demoCtx = { ...toolContextFor(demoViewer, "owner", V2_NOW), demo: true };
    const demo = await runToolDirect(
      { tools: toolsForRole("owner"), ctx: demoCtx },
      "sql_fraga",
      { sql: "select count(*) from orders", syfte: "Test" },
      randomUUID(),
    );
    expect(demo.ok).toBe(false);
  });

  it("en läsare som ändå når exekveraren får 0 rader ur vyerna", async () => {
    const out = await executeReadOnly(
      sessionUser(fx.viewer),
      "select count(*)::int as n from orders",
      {
        timeZone: "Europe/Stockholm",
      },
    );
    expect(out.rader[0]).toEqual({ n: 0 });
  });
});
