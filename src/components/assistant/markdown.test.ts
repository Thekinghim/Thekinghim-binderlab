import { describe, expect, it } from "vitest";

import {
  inlineText,
  looksNumeric,
  parseInline,
  parseMarkdown,
  safeHref,
  splitRow,
} from "./markdown";

describe("parseInline", () => {
  it("fetstil, kursiv, kod och interna länkar", () => {
    expect(parseInline("**BL-001** tjänade *mest* i `oktober`")).toEqual([
      { type: "strong", children: [{ type: "text", text: "BL-001" }] },
      { type: "text", text: " tjänade " },
      { type: "em", children: [{ type: "text", text: "mest" }] },
      { type: "text", text: " i " },
      { type: "code", text: "oktober" },
    ]);
    expect(parseInline("[Lönsamhet](/lonsamhet?period=30d)")).toEqual([
      {
        type: "link",
        href: "/lonsamhet?period=30d",
        children: [{ type: "text", text: "Lönsamhet" }],
      },
    ]);
  });

  it("externa länkar och javascript blir text", () => {
    expect(inlineText(parseInline("[klicka](javascript:alert(1))"))).toContain("klicka");
    expect(parseInline("[x](https://example.com)")).toEqual([{ type: "text", text: "x" }]);
    expect(safeHref("//evil.example")).toBeNull();
    expect(safeHref("/order")).toBe("/order");
  });

  it("räknesätt och understreck i ord står kvar", () => {
    expect(inlineText(parseInline("5 * 3 = 15"))).toBe("5 * 3 = 15");
    expect(parseInline("awish_namn och order_id")).toEqual([
      { type: "text", text: "awish_namn och order_id" },
    ]);
  });

  it("HTML blir text", () => {
    expect(parseInline("<img src=x onerror=alert(1)>")).toEqual([
      { type: "text", text: "<img src=x onerror=alert(1)>" },
    ]);
  });
});

describe("parseMarkdown", () => {
  it("stycken, listor och rubriker", () => {
    const blocks = parseMarkdown(
      "## Läget\nFörsta raden\nfortsätter.\n\n- ett\n- två\n\n1. a\n2. b",
    );
    expect(blocks.map((b) => b.type)).toEqual(["h", "p", "ul", "ol"]);
    const p = blocks[1];
    if (p?.type !== "p") throw new Error("inget stycke");
    expect(inlineText(p.inline)).toBe("Första raden fortsätter.");
  });

  it("tabeller med högerställda talkolumner", () => {
    const [table] = parseMarkdown(
      "| Automat | Vinst | Pack |\n|---|---|---|\n| BL-001 | 1 234 kr | 12 |\n| BL-002 | −56 kr | 3 |",
    );
    expect(table).toMatchObject({ type: "table", align: ["left", "right", "right"] });
    if (table?.type !== "table") throw new Error("ingen tabell");
    expect(table.rows).toHaveLength(2);
    expect(inlineText(table.rows[1]![1]!)).toBe("−56 kr");
  });

  it("en tabell utan avgränsare (medan den strömmar) är text", () => {
    expect(parseMarkdown("| Automat | Vinst |")[0]?.type).toBe("p");
  });

  it("korta rader fylls ut", () => {
    const [t] = parseMarkdown("a | b | c\n--|--|--\n1 | 2");
    if (t?.type !== "table") throw new Error("ingen tabell");
    expect(t.rows[0]).toHaveLength(3);
  });

  it("kodblock, citat och linje", () => {
    expect(parseMarkdown("```\nselect 1\n```\n> notera\n\n---").map((b) => b.type)).toEqual([
      "code",
      "quote",
      "hr",
    ]);
  });
});

describe("hjälp", () => {
  it("splitRow och looksNumeric", () => {
    expect(splitRow("| a \\| b | c |")).toEqual(["a | b", "c"]);
    expect(looksNumeric("1 234 kr")).toBe(true);
    expect(looksNumeric("12,5 %")).toBe(true);
    expect(looksNumeric("BL-001")).toBe(false);
  });
});
