import type Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";

import { echoContent } from "./echo";

type Block = Anthropic.Beta.BetaContentBlock;

const text = (t: string): Block => ({ type: "text", text: t, citations: null });
const thinking = (t: string): Block =>
  ({ type: "thinking", thinking: t, signature: `sig-${t}` }) as Block;
const toolUse = (id: string): Block => ({ type: "tool_use", id, name: "lager", input: {} });
const fallback = (): Block =>
  ({
    type: "fallback",
    from: { model: "claude-opus-5-5" },
    to: { model: "claude-opus-5" },
    trigger: { type: "refusal" },
  }) as unknown as Block;
const serverUse = (id: string): Block =>
  ({ type: "server_tool_use", id, name: "web_search", input: { query: "x" } }) as Block;
const serverResult = (id: string): Block =>
  ({ type: "web_search_tool_result", tool_use_id: id, content: [] }) as unknown as Block;

describe("echoContent", () => {
  it("lämnar ett vanligt svar orört", () => {
    const content = [thinking("a"), text("Hej"), toolUse("t1")];
    expect(echoContent(content)).toEqual(content);
  });

  it("utelämnar tänkande och verktygsanrop före det sista fallback-blocket", () => {
    const fb = fallback();
    const after = [thinking("b"), text(" fortsättning"), toolUse("t2")];
    const out = echoContent([
      thinking("a"),
      text("Början"),
      toolUse("t1"),
      serverUse("s1"),
      serverResult("s1"),
      serverUse("s2"),
      fb,
      ...after,
    ]);
    expect(out).toEqual([text("Början"), serverUse("s1"), serverResult("s1"), fb, ...after]);
  });

  it("räknar från det sista fallback-blocket när reserven bytts två gånger", () => {
    const f1 = fallback();
    const f2 = fallback();
    const out = echoContent([thinking("a"), f1, thinking("b"), text("x"), f2, thinking("c")]);
    expect(out).toEqual([f1, text("x"), f2, thinking("c")]);
  });
});
