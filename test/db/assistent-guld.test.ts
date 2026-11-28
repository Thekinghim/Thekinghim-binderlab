/**
 * Guldfrågorna (docs/assistent-v2-plan.md, avsnitt 9) med scriptad modell mot den påhittade
 * fixturen: varje fråga går den väg som planen anger (rätt verktyg, rätt parametrar), verktyget
 * ger rätt underlag, och svaret byggt av underlaget godkänns av kontrollen. Ingen riktig modell.
 */

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";

import { confirmActionFor } from "@/server/assistant/actions-service";
import type { ModelClient, ModelTurnRequest } from "@/server/assistant/model-client";
import type { AssistantEvent, ToolCallRecord } from "@/server/assistant/protocol";
import {
  lastToolResults,
  scriptedMessage,
  textBlock,
  toolUseBlock,
} from "@/server/assistant/scripted";
import { askAssistant } from "@/server/assistant/service";

import { asPostgres, rows } from "./helpers";
import { seedV2Fixture, V2_NOW, type V2Fixture } from "./assistent-v2-fixture";

const READY = { status: "ready", provider: "local", model: "lokal-testmodell" } as const;

let fx: V2Fixture;

beforeAll(async () => {
  fx = await seedV2Fixture();
});

interface Step {
  readonly calls: ReadonlyArray<{ name: string; input: Record<string, unknown> }>;
}

/**
 * En scriptad modell: varv 1 anropar verktygen, varv 2 svarar med en text som `answer`
 * bygger av verktygsresultaten (som modellen skulle).
 */
function goldClient(
  step: Step,
  answer: (results: Array<{ data: unknown; sammanfattning: string }>) => string,
): ModelClient & { requests: ModelTurnRequest[] } {
  const requests: ModelTurnRequest[] = [];
  return {
    provider: "anthropic",
    model: "claude-opus-5-5",
    requests,
    async turn(request) {
      requests.push(request);
      if (requests.length === 1) {
        return scriptedMessage(
          "claude-opus-5-5",
          step.calls.map((c) => toolUseBlock(c.name, c.input)),
        );
      }
      const results = lastToolResults(request.messages).map(
        (r) => JSON.parse(r.content) as { data: unknown; sammanfattning: string },
      );
      return scriptedMessage("claude-opus-5-5", [textBlock(answer(results))]);
    },
  };
}

async function gold(
  question: string,
  step: Step,
  answer: (results: Array<{ data: unknown; sammanfattning: string }>) => string,
  options: { conversationId?: string } = {},
) {
  const owner = await fx.viewerOf(fx.owner);
  const events: AssistantEvent[] = [];
  const client = goldClient(step, answer);
  await askAssistant({
    viewer: owner,
    question,
    conversationId: options.conversationId ?? randomUUID(),
    now: V2_NOW,
    config: READY,
    client,
    emit: (e) => events.push(e),
  });
  const calls = events
    .filter((e): e is Extract<AssistantEvent, { type: "tool_result" }> => e.type === "tool_result")
    .map((e) => e.call);
  const done = events.find((e) => e.type === "done") as Extract<AssistantEvent, { type: "done" }>;
  return { calls, done, events, client };
}

const dataOf = <T>(call: ToolCallRecord | undefined) =>
  (call?.result as { data: T } | undefined)?.data as T;

describe("guldfrågorna", () => {
  it("1. Hur har försäljningen gått idag? → dagslage mot 4 lördagar, per automat, topp", async () => {
    const r = await gold(
      "Hur har försäljningen gått idag?",
      { calls: [{ name: "dagslage", input: {} }] },
      ([res]) => {
        const d = res!.data as { hittills: { kr: string; order: number }; prognos: { kr: string } };
        return `Hittills i dag ${d.hittills.kr} på ${d.hittills.order} order, prognos ${d.prognos.kr}.`;
      },
    );
    const d = dataOf<{
      klockslag: string;
      hittills: { order: number };
      jamforelse: unknown[];
      perAutomat: unknown[];
      toppTitlar: unknown[];
      prognos: { metod: string; intervall: string };
    }>(r.calls[0]);
    expect(r.calls[0]!.ok).toBe(true);
    expect(d.klockslag).toBe("14:30");
    // BL-T01–T03 kl. 10 och 13, BL-T04 kl. 13: 7 order före 14:30.
    expect(d.hittills.order).toBe(7);
    expect(d.jamforelse).toHaveLength(4);
    expect(d.perAutomat).toHaveLength(4);
    expect(d.toppTitlar.length).toBeGreaterThan(0);
    expect(d.prognos.metod).toMatch(/andelen/);
    expect(r.done.verification.unverified).toEqual([]);
  });

  it("2. Jämför med förra lördagen, vad slutar vi på? → dagslage veckor 1 med intervall", async () => {
    const r = await gold(
      "Kolla vår totala nu, jämför med förra lördagen och vad tror du vi slutar på idag",
      { calls: [{ name: "dagslage", input: { veckor: 1 } }] },
      ([res]) => {
        const d = res!.data as { prognos: { kr: string; intervall: string } };
        return `Vi slutar troligen på ${d.prognos.kr} (${d.prognos.intervall}).`;
      },
    );
    const d = dataOf<{ jamforelse: Array<{ datum: string }>; prognos: { intervall: string } }>(
      r.calls[0],
    );
    expect(d.jamforelse.map((w) => w.datum)).toEqual(["2026-11-21"]);
    expect(d.prognos.intervall).toMatch(/kr–/);
    expect(r.done.verification.unverified).toEqual([]);
  });

  it("3. Utan rabatten, vad hade totalen varit igår? → sql_fraga mot orders och saljpris_dag + rakna", async () => {
    const query =
      "with igar as (select automat_kod, titel, count(*) as antal, sum(belopp_kr) as intakt_kr from orders where datum = '2026-11-27' and not ar_testkop and not ar_1kr group by 1, 2), fore as (select automat_kod, titel, max(pris_kr) as pris_kr from saljpris_dag where datum between '2026-11-13' and '2026-11-20' group by 1, 2) select sum(i.intakt_kr) as intakt_kr, sum(i.antal * coalesce(f.pris_kr, i.intakt_kr / i.antal)) as utan_rabatt_kr from igar i left join fore f using (automat_kod, titel)";
    const r = await gold(
      "Om vi inte hade haft black friday-priser vad hade totalen varit igår?",
      {
        calls: [
          { name: "sql_fraga", input: { sql: query, syfte: "Igår med och utan rabatt" } },
          { name: "rakna", input: { uttryck: [{ etikett: "Skillnad", uttryck: "100 - 100" }] } },
        ],
      },
      ([res]) => {
        const row = (res!.data as { rader: Array<{ intakt_kr: number; utan_rabatt_kr: number }> })
          .rader[0]!;
        return `I går blev det ${row.intakt_kr} kr; utan rabatt ${row.utan_rabatt_kr} kr.`;
      },
    );
    // Verktygen körs parallellt: ordningen i strömmen följer vilket som blir klart först.
    expect(r.calls.map((c) => [c.name, c.ok]).sort()).toEqual([
      ["rakna", true],
      ["sql_fraga", true],
    ]);
    const sqlCall = r.calls.find((c) => c.name === "sql_fraga");
    const row = dataOf<{ rader: Array<{ intakt_kr: number }> }>(sqlCall).rader[0]!;
    expect(Number(row.intakt_kr)).toBeGreaterThan(0);
    expect(r.done.verification.unverified).toEqual([]);
  });

  it("4. Sämst i automaten sedan start, måste vara i maskinen nu → takt_i_automat per vecka", async () => {
    const r = await gold(
      "I automat 1 sen vi startade, vad har sålt absolut sämst? (MÅSTE VARA I MASKINEN NU)",
      { calls: [{ name: "takt_i_automat", input: { automat: "BL-T01" } }] },
      ([res]) => {
        const first = (res!.data as { rader: Array<{ titel: string; packPerVecka: string }> })
          .rader[0]!;
        return `Sämst är ${first.titel}: ${first.packPerVecka} pack per vecka.`;
      },
    );
    const d = dataOf<{ matt: string; rader: Array<{ titel: string; iAutomaten: number }> }>(
      r.calls[0],
    );
    expect(d.matt).toMatch(/per vecka/);
    expect(d.rader.map((x) => x.titel).sort()).toEqual([
      "Kortpack A",
      "Kortpack B",
      "Kortpack C",
      "Mystery pack",
    ]);
    expect(r.done.verification.unverified).toEqual([]);
  });

  it("5. Vilka packs skulle du byta ut, ta 14 dagar → takt_i_automat med ej_i_automat", async () => {
    const r = await gold(
      "Vilka packs skulle du byta ut, ta 14 dagar",
      { calls: [{ name: "takt_i_automat", input: { dagar: 14 } }] },
      ([res]) => {
        const d = res!.data as { ej_i_automat: Array<{ titel: string; iVartLager: number }> };
        return `Lägg in ${d.ej_i_automat[0]!.titel} (${d.ej_i_automat[0]!.iVartLager} i lager).`;
      },
    );
    const d = dataOf<{
      fonster: string;
      ej_i_automat: Array<{ titel: string; iVartLager: number }>;
    }>(r.calls[0]);
    expect(d.fonster).toBe("senaste 14 dagarna");
    expect(d.ej_i_automat).toEqual([
      expect.objectContaining({ titel: "Kortpack Lager", iVartLager: 30 }),
    ]);
    expect(r.done.verification.unverified).toEqual([]);
  });

  it("6. Butikens vinstmarginal mot förra perioden → butik_resultat med jämförelse och regeln från 1 nov.", async () => {
    const r = await gold(
      "Vad är Butik Alfas vinstmarginal 14 nov-idag, bättre än 14 okt-14 nov?",
      {
        calls: [
          {
            name: "butik_resultat",
            input: {
              butik: "Butik Alfa",
              fran: "2026-11-14",
              till: "2026-11-28",
              jamfor_fran: "2026-10-14",
              jamfor_till: "2026-11-13",
            },
          },
        ],
      },
      ([res]) => {
        const d = res!.data as {
          period: { marginalVarDel: string; varDel: string };
          jamforelse: { marginalVarDel: string };
        };
        return `Marginalen är ${d.period.marginalVarDel} (vår del ${d.period.varDel}) mot ${d.jamforelse.marginalVarDel} förra perioden.`;
      },
    );
    const d = dataOf<{
      period: { order: number; butikensAndelOre: number; vinstForeButikensAndelOre: number };
      jamforelse: { order: number } | null;
      varfor: Record<string, string> | null;
      regel: string;
    }>(r.calls[0]);
    expect(r.calls[0]!.ok).toBe(true);
    expect(d.period.order).toBeGreaterThan(0);
    expect(d.jamforelse?.order).toBeGreaterThan(0);
    // Vinstdelning 50 %: butikens andel är högst halva vinsten före andelen.
    expect(d.period.butikensAndelOre).toBeLessThanOrEqual(
      d.period.vinstForeButikensAndelOre / 2 + 1,
    );
    expect(d.varfor).not.toBeNull();
    expect(d.regel).toMatch(/2026-11-01/);
    expect(r.done.verification.unverified).toEqual([]);
  });

  it("7. Inköp 233 kr, vad ska vi sälja för? → prissimulering med inkop_kr", async () => {
    const r = await gold(
      "Kortpack A inköp 233 kr, vad ska vi sälja för?",
      {
        calls: [
          {
            name: "prissimulering",
            input: { titlar: [{ titel: "Kortpack A", inkop_kr: 233, nytt_pris_kr: 299 }] },
          },
        ],
      },
      ([res]) => {
        const t = (
          res!.data as {
            titlar: Array<{ nu: { varDelPerPack: string }; efter: { varDelPerPack: string } }>;
          }
        ).titlar[0]!;
        return `Med 233 kr i inköp blir vår del ${t.nu.varDelPerPack} per pack i dag och ${t.efter.varDelPerPack} vid 299 kr.`;
      },
    );
    const t = dataOf<{ titlar: Array<{ tanktInkop: boolean; nu: { varDelPerPack: string } }> }>(
      r.calls[0],
    ).titlar[0]!;
    expect(r.calls[0]!.ok).toBe(true);
    expect(t.tanktInkop).toBe(true);
    // 79 kr mot kund och 233 kr i inköp: förlust per pack.
    expect(t.nu.varDelPerPack).toMatch(/^[−-]/);
  });

  it("8. Har någon fyllt på automat 3 idag? → sql_fraga mot lagerhandelser med vem och Awish", async () => {
    const r = await gold(
      "Kan du kolla om någon gjort påfyllning på automat 3 idag?",
      {
        calls: [
          {
            name: "sql_fraga",
            input: {
              sql: "select tid, titel, typ, antal, vem, vem_roll, awish_status from lagerhandelser where datum = '2026-11-28' and automat_kod = 'BL-T03'",
              syfte: "Påfyllningar i dag i BL-T03",
            },
          },
        ],
      },
      ([res]) => {
        const row = (res!.data as { rader: Array<{ antal: number; vem_roll: string }> }).rader[0]!;
        return `Ja, ${row.antal} pack fylldes på (${row.vem_roll}), och Awish fick det.`;
      },
    );
    const rader = dataOf<{ rader: Array<Record<string, unknown>> }>(r.calls[0]).rader;
    expect(rader).toEqual([
      expect.objectContaining({
        typ: "refill",
        antal: 5,
        vem_roll: "refiller",
        awish_status: "skickad",
      }),
    ]);
    expect(r.done.verification.unverified).toEqual([]);
  });

  it("9. Vad har automat 4 för maskinnummer? → automat_status med kod och Awish-nummer", async () => {
    const r = await gold(
      "Vad för maskinnummer har automat 4?",
      { calls: [{ name: "automat_status", input: { automat: "BL-T04" } }] },
      ([res]) => {
        const a = (res!.data as { automater: Array<{ kod: string; awishEnhetsnummer: string }> })
          .automater[0]!;
        return `${a.kod}, Awish-enhet ${a.awishEnhetsnummer}.`;
      },
    );
    const a = dataOf<{ automater: Array<{ kod: string; awishEnhetsnummer: string }> }>(
      r.calls[0],
    ).automater;
    expect(a).toEqual([expect.objectContaining({ kod: "BL-T04", awishEnhetsnummer: "90004" })]);
    expect(r.done.verification.unverified).toEqual([]);
  });

  it("10. Det är gratispack, markera dem som testköp → foresla_atgard, bekräfta, order markerade", async () => {
    const r = await gold(
      "Det är gratispack, markera dem som testköp",
      {
        calls: [
          {
            name: "foresla_atgard",
            input: {
              typ: "testkop_markera",
              awish_namn: "goods",
              belopp_kr: 1,
              fran: "2026-11-27",
              till: "2026-11-27",
            },
          },
        ],
      },
      () => "Jag har lagt fram förslaget, tryck Bekräfta.",
    );
    const proposed = r.events.find((e) => e.type === "action_proposed") as Extract<
      AssistantEvent,
      { type: "action_proposed" }
    >;
    expect(proposed.action.summary).toMatch(/^Markera 3 order som testköp/);
    expect(r.done.proposals).toHaveLength(1);
    const owner = await fx.viewerOf(fx.owner);
    expect(await confirmActionFor(owner, proposed.action.id, { now: V2_NOW })).toMatchObject({
      ok: true,
    });
    const marked = await asPostgres((tx) =>
      rows<{ n: number }>(
        tx,
        sql`select count(*)::int as n from public.orders
            where id = any(${`{${fx.goodsOrderIds.join(",")}}`}::uuid[]) and test_purchase_at is not null`,
      ),
    );
    expect(marked[0]!.n).toBe(3);
  });

  it("11. Påminn mig söndag 20:00 → foresla_atgard paminnelse, bekräfta, rad i reminders", async () => {
    const r = await gold(
      "Påminn mig söndag 20:00 att ändra tillbaka priserna",
      {
        calls: [
          {
            name: "foresla_atgard",
            input: {
              typ: "paminnelse",
              text: "Ändra tillbaka priserna (guld)",
              datum: "2026-11-29",
              klockslag: "20:00",
            },
          },
        ],
      },
      () => "Jag har lagt fram påminnelsen, tryck Bekräfta.",
    );
    const proposal = r.done.proposals?.[0];
    expect(proposal?.summary).toMatch(/söndag 29 nov\.? 20:00/);
    const owner = await fx.viewerOf(fx.owner);
    expect(await confirmActionFor(owner, proposal!.id)).toMatchObject({ ok: true });
    const [row] = await asPostgres((tx) =>
      rows<{ due: string }>(
        tx,
        sql`select to_char(due_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI') as due from public.reminders
            where text = 'Ändra tillbaka priserna (guld)'`,
      ),
    );
    expect(row!.due).toBe("2026-11-29T19:00");
  });

  it("12. Kontot utan namn är <namn> → spara_minne, syns i nästa samtals systemprompt", async () => {
    const r = await gold(
      "Kontot utan namn är Testnamn",
      {
        calls: [
          { name: "spara_minne", input: { text: "Kontot utan namn är Testnamn", typ: "namn" } },
        ],
      },
      () => "Sparat.",
    );
    expect(r.events.some((e) => e.type === "memory_saved")).toBe(true);
    const next = await gold(
      "Hej",
      { calls: [{ name: "rakna", input: { uttryck: [{ etikett: "x", uttryck: "1+1" }] } }] },
      () => "Hej!",
    );
    const system = next.client.requests[0]!.system.map((b) => b.text).join("\n");
    expect(system).toContain("<minne>");
    expect(system).toContain("Kontot utan namn är Testnamn");
  });
});
