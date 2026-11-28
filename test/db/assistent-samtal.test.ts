/**
 * Samtal i assistenten v2 (docs/assistent-v2-plan.md, avsnitt 7): fråga 2 börjar med exakt
 * de meddelanden som fråga 1 skickade och fick (inklusive thinking-block med signatur),
 * systemprompten är densamma i båda frågorna, och ett byte av roll ger textläget.
 */

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";

import type Anthropic from "@anthropic-ai/sdk";

import type { ModelClient, ModelTurnRequest } from "@/server/assistant/model-client";
import type { AssistantEvent } from "@/server/assistant/protocol";
import { scriptedMessage, textBlock, toolUseBlock } from "@/server/assistant/scripted";
import { listConversationsFor, loadConversationTurnsFor } from "@/server/assistant/log";
import { askAssistant } from "@/server/assistant/service";

import { asPostgres, rows } from "./helpers";
import { seedV2Fixture, V2_NOW, type V2Fixture } from "./assistent-v2-fixture";

const READY = { status: "ready", provider: "local", model: "lokal-testmodell" } as const;

function recordingClient(
  script: (request: ModelTurnRequest, turn: number) => ReturnType<typeof scriptedMessage>,
): ModelClient & { requests: ModelTurnRequest[] } {
  const requests: ModelTurnRequest[] = [];
  return {
    provider: "anthropic",
    model: "claude-opus-5-5",
    requests,
    async turn(request) {
      requests.push(JSON.parse(JSON.stringify(request)) as ModelTurnRequest);
      return script(request, requests.length);
    },
  };
}

const thinking = (text: string, signature: string) =>
  ({ type: "thinking", thinking: text, signature }) as Anthropic.Beta.BetaThinkingBlock;

let fx: V2Fixture;

beforeAll(async () => {
  fx = await seedV2Fixture();
});

async function ask(args: Omit<Parameters<typeof askAssistant>[0], "emit">) {
  const events: AssistantEvent[] = [];
  await askAssistant({ ...args, emit: (e) => events.push(e) });
  return events;
}

describe("samtal", () => {
  it("fråga 2 börjar med exakt det fråga 1 skickade och fick, och systemprompten är densamma", async () => {
    const owner = await fx.viewerOf(fx.owner);
    const conversationId = randomUUID();
    const first = recordingClient((_req, turn) =>
      turn === 1
        ? scriptedMessage("claude-opus-5-5", [
            thinking("Jag behöver dagsläget.", "sig-1"),
            toolUseBlock("dagslage", {}, "toolu_v2_1"),
          ])
        : scriptedMessage("claude-opus-5-5", [
            thinking("Nu kan jag svara.", "sig-2"),
            textBlock("Det går bra i dag."),
          ]),
    );
    await ask({
      viewer: owner,
      question: "Hur går det idag?",
      conversationId,
      now: V2_NOW,
      config: READY,
      client: first,
    });
    const second = recordingClient(() => scriptedMessage("claude-opus-5-5", [textBlock("Ja.")]));
    await ask({
      viewer: owner,
      question: "Och per automat?",
      conversationId,
      now: V2_NOW,
      config: READY,
      client: second,
    });

    const sentFirst = first.requests[1]!.messages; // fråga, verktygsanrop, resultat
    const prior = second.requests[0]!.messages;
    expect(prior.slice(0, 3)).toEqual(sentFirst);
    // Svaret i fråga 1 (thinking med signatur + text) kommer därefter, oförändrat.
    expect(prior[3]).toEqual({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Nu kan jag svara.", signature: "sig-2" },
        { type: "text", text: "Det går bra i dag.", citations: null },
      ],
    });
    expect(prior[1]).toMatchObject({
      role: "assistant",
      content: [
        { type: "thinking", signature: "sig-1" },
        { type: "tool_use", name: "dagslage" },
      ],
    });
    expect(JSON.stringify(prior[4])).toContain("Och per automat?");
    expect(prior).toHaveLength(5);
    expect(second.requests[0]!.system).toEqual(first.requests[0]!.system);
    expect(second.requests[0]!.tools).toEqual(first.requests[0]!.tools);
    // Datum och klockslag ligger i frågan, inte i systemprompten.
    expect(JSON.stringify(first.requests[0]!.system)).not.toContain("2026-11-28");
    expect(JSON.stringify(prior[0])).toContain("Nu: lördag 2026-11-28 kl. 14:30");

    const [conv] = await asPostgres((tx) =>
      rows<{ questions: number }>(
        tx,
        sql`select questions from public.assistant_conversations where id = ${conversationId}::uuid`,
      ),
    );
    expect(conv!.questions).toBe(2);
  });

  it("byte av roll mitt i samtalet ger textläget", async () => {
    const conversationId = randomUUID();
    const admin = await fx.viewerOf(fx.admin);
    const first = recordingClient(() =>
      scriptedMessage("claude-opus-5-5", [thinking("t", "sig-x"), textBlock("Hej!")]),
    );
    await ask({
      viewer: admin,
      question: "Hej",
      conversationId,
      now: V2_NOW,
      config: READY,
      client: first,
    });
    await asPostgres((tx) =>
      tx.execute(sql`update public.memberships set role = 'viewer'
                     where organization_id = ${fx.orgId}::uuid and user_id = ${fx.admin.id}::uuid`),
    );
    try {
      const downgraded = await fx.viewerOf(fx.admin);
      const second = recordingClient(() => scriptedMessage("claude-opus-5-5", [textBlock("Ja.")]));
      await ask({
        viewer: downgraded,
        question: "Och sen?",
        conversationId,
        now: V2_NOW,
        config: READY,
        client: second,
      });
      const msgs = second.requests[0]!.messages;
      // Textläget: tidigare fråga och svar som text, inget tänkande.
      expect(JSON.stringify(msgs)).not.toContain("sig-x");
      const [log] = await asPostgres((tx) =>
        rows<{ mode: string; n: number }>(
          tx,
          sql`select usage->>'historyMode' as mode, jsonb_array_length(transcript)::int as n from public.assistant_logs
              where conversation_id = ${conversationId}::uuid order by created_at desc limit 1`,
        ),
      );
      expect(log).toEqual({ mode: "text", n: 0 });
      // Läsaren får inte v2-verktygen för fri analys och åtgärder.
      const names = second.requests[0]!.tools.map((t) => ("name" in t ? t.name : ""));
      expect(names).not.toContain("sql_fraga");
      expect(names).not.toContain("foresla_atgard");
      expect(names).not.toContain("web_search");
    } finally {
      await asPostgres((tx) =>
        tx.execute(sql`update public.memberships set role = 'admin'
                       where organization_id = ${fx.orgId}::uuid and user_id = ${fx.admin.id}::uuid`),
      );
    }
  });

  it("ägaren får webbsökningen; demon får inga v2-verktyg", async () => {
    const owner = await fx.viewerOf(fx.owner);
    const c = recordingClient(() => scriptedMessage("claude-opus-5-5", [textBlock("Ok.")]));
    await ask({
      viewer: owner,
      question: "Hej",
      conversationId: randomUUID(),
      now: V2_NOW,
      config: READY,
      client: c,
    });
    const web = c.requests[0]!.tools.find((t) => "type" in t && t.type === "web_search_20260209");
    expect(web).toMatchObject({
      name: "web_search",
      max_uses: 5,
      user_location: { country: "SE" },
    });

    const demo = await fx.viewerOf(fx.demoOwner, fx.demoOrgId);
    const d = recordingClient(() => scriptedMessage("claude-opus-5-5", [textBlock("Ok.")]));
    await ask({
      viewer: demo,
      question: "Hej",
      conversationId: randomUUID(),
      now: V2_NOW,
      config: READY,
      client: d,
    });
    const names = d.requests[0]!.tools.map((t) => ("name" in t ? t.name : ""));
    for (const name of ["sql_fraga", "foresla_atgard", "spara_minne", "dagslage", "web_search"]) {
      expect(names).not.toContain(name);
    }
  });

  it("ett avböjande sparas inte i transkriptet, och nästa fråga fortsätter ordagrant", async () => {
    const owner = await fx.viewerOf(fx.owner);
    const conversationId = randomUUID();
    const refuse = recordingClient(() =>
      scriptedMessage("claude-opus-5-5", [textBlock("…")], "refusal"),
    );
    const events = await ask({
      viewer: owner,
      question: "Något",
      conversationId,
      now: V2_NOW,
      config: READY,
      client: refuse,
    });
    expect((events.at(-1) as { status?: string }).status).toBe("refused");
    const next = recordingClient(() => scriptedMessage("claude-opus-5-5", [textBlock("Ok.")]));
    await ask({
      viewer: owner,
      question: "Nästa",
      conversationId,
      now: V2_NOW,
      config: READY,
      client: next,
    });
    expect(next.requests[0]!.messages).toHaveLength(1);
  });
});

describe("samtalen i chatten (lista och ett samtal)", () => {
  it("listan visar bara egna samtal, och ett samtal läses in med förslagets läge", async () => {
    const owner = await fx.viewerOf(fx.owner);
    const conversationId = randomUUID();
    const client = recordingClient((_req, turn) =>
      turn === 1
        ? scriptedMessage("claude-opus-5-5", [
            toolUseBlock(
              "foresla_atgard",
              {
                typ: "paminnelse",
                text: "ändra tillbaka priserna",
                datum: "2026-11-29",
                klockslag: "20:00",
              },
              "toolu_lista_1",
            ),
          ])
        : scriptedMessage("claude-opus-5-5", [textBlock("Jag har lagt fram förslaget.")]),
    );
    await ask({
      viewer: owner,
      question: "Påminn mig i morgon 20:00 att ändra tillbaka priserna",
      conversationId,
      now: V2_NOW,
      config: READY,
      client,
    });

    const mine = await listConversationsFor(owner.user, owner.organization.id, 50, {
      role: "owner",
    });
    const item = mine.find((c) => c.id === conversationId);
    expect(item).toMatchObject({ questions: 1 });
    expect(item?.title).toContain("Påminn mig");

    // Någon annan i organisationen (läsaren) ser inte ägarens samtal i sin lista.
    const viewer = await fx.viewerOf(fx.viewer);
    const theirs = await listConversationsFor(viewer.user, viewer.organization.id, 50, {
      role: "viewer",
    });
    expect(theirs.some((c) => c.id === conversationId)).toBe(false);
    expect(
      await loadConversationTurnsFor(viewer.user, viewer.organization.id, conversationId, {
        role: "viewer",
      }),
    ).toEqual([]);

    const turns = await loadConversationTurnsFor(
      owner.user,
      owner.organization.id,
      conversationId,
      { role: "owner" },
    );
    expect(turns).toHaveLength(1);
    const proposal = turns[0]!.toolCalls.find((c) => c.proposal)?.proposal;
    expect(proposal).toBeDefined();
    expect(turns[0]!.proposals[proposal!.id]).toEqual({ state: "proposed", message: null });
  });
});
