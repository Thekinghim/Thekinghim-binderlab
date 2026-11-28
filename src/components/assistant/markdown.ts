/**
 * Säker markdown för assistentens svar: stycken, rubriker, punkt- och nummerlistor,
 * tabeller, citat, kodblock, fetstil, kursiv, kod och interna länkar. Ingen HTML: allt blir
 * text i React-noder (markdown-view.tsx), så att ett svar aldrig kan rita egna element.
 * Tål halvfärdig text medan svaret strömmar (en tabell utan avgränsarrad är ännu text).
 * Rena funktioner, testas i markdown.test.ts.
 */

export type Inline =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "strong"; readonly children: readonly Inline[] }
  | { readonly type: "em"; readonly children: readonly Inline[] }
  | { readonly type: "code"; readonly text: string }
  | { readonly type: "link"; readonly href: string; readonly children: readonly Inline[] };

export type Align = "left" | "right";

export type Block =
  | { readonly type: "p"; readonly inline: readonly Inline[] }
  | { readonly type: "h"; readonly level: 1 | 2 | 3; readonly inline: readonly Inline[] }
  | { readonly type: "ul"; readonly items: ReadonlyArray<readonly Inline[]> }
  | {
      readonly type: "ol";
      readonly start: number;
      readonly items: ReadonlyArray<readonly Inline[]>;
    }
  | { readonly type: "quote"; readonly inline: readonly Inline[] }
  | { readonly type: "code"; readonly text: string }
  | { readonly type: "hr" }
  | {
      readonly type: "table";
      readonly head: ReadonlyArray<readonly Inline[]>;
      readonly align: readonly Align[];
      readonly rows: ReadonlyArray<ReadonlyArray<readonly Inline[]>>;
    };

/** Bara länkar inom appen ("/lonsamhet?…"); allt annat visas som text. */
export function safeHref(href: string): string | null {
  const h = href.trim();
  return /^\/(?!\/)[^\s<>"'\\]*$/.test(h) ? h : null;
}

/**
 * Inline: **fet**, *kursiv* / _kursiv_, `kod`, [text](/sida). Kursiv kräver ett ord direkt
 * innanför markeringen, så att "5 * 3" och "a_b" står kvar som de är.
 */
export function parseInline(src: string): Inline[] {
  const out: Inline[] = [];
  let text = "";
  const flush = () => {
    if (text) out.push({ type: "text", text });
    text = "";
  };
  let i = 0;
  while (i < src.length) {
    const rest = src.slice(i);
    // `kod`
    if (rest[0] === "`") {
      const end = rest.indexOf("`", 1);
      if (end > 1) {
        flush();
        out.push({ type: "code", text: rest.slice(1, end) });
        i += end + 1;
        continue;
      }
    }
    // **fet** eller __fet__
    const strong = /^(\*\*|__)(?=\S)([\s\S]*?\S)\1/.exec(rest);
    if (strong) {
      flush();
      out.push({ type: "strong", children: parseInline(strong[2]!) });
      i += strong[0].length;
      continue;
    }
    // *kursiv* eller _kursiv_ (inte mitt i ett ord för _)
    const em = /^([*_])(?=[^\s*_])([^*_\n]*?[^\s*_])\1(?![\p{L}\p{N}])/u.exec(rest);
    const prev = i > 0 ? src[i - 1]! : " ";
    if (em && !(em[1] === "_" && /[\p{L}\p{N}]/u.test(prev))) {
      flush();
      out.push({ type: "em", children: parseInline(em[2]!) });
      i += em[0].length;
      continue;
    }
    // [text](href)
    const link = /^\[([^\]\n]+)\]\(([^)\s]+)\)/.exec(rest);
    if (link) {
      flush();
      const href = safeHref(link[2]!);
      if (href) out.push({ type: "link", href, children: parseInline(link[1]!) });
      else out.push(...parseInline(link[1]!));
      i += link[0].length;
      continue;
    }
    text += src[i];
    i += 1;
  }
  flush();
  return out;
}

/** Cellerna i en tabellrad ("| a | b |" eller "a | b"). Escapade \| står kvar som tecken. */
export function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\" && s[i + 1] === "|") {
      cur += "|";
      i += 1;
    } else if (s[i] === "|") {
      cells.push(cur.trim());
      cur = "";
    } else cur += s[i];
  }
  cells.push(cur.trim());
  return cells;
}

const SEPARATOR = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

/** Ser cellen ut som ett tal ("1 234 kr", "−12 %", "4,5")? Sådana kolumner högerställs. */
export function looksNumeric(cell: string): boolean {
  const c = cell.replace(/\*\*/g, "").trim();
  return (
    /^[−+-]?\s?[\d\s\u00a0\u202f.,]+\s?(kr|%|st|pack|dagar|d|h|min|tkr|kr\/d)?$/i.test(c) &&
    /\d/.test(c)
  );
}

function isTableStart(lines: readonly string[], i: number): boolean {
  const head = lines[i]!;
  const sep = lines[i + 1];
  return head.includes("|") && sep !== undefined && SEPARATOR.test(sep);
}

const LIST_UL = /^\s*[-•*+]\s+(.*)$/;
const LIST_OL = /^\s*(\d{1,3})[.)]\s+(.*)$/;
const HEADING = /^\s*(#{1,6})\s+(.*?)\s*#*\s*$/;

/** Hela svaret som block. */
export function parseMarkdown(src: string): Block[] {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let para: string[] = [];
  const flushPara = () => {
    if (para.length > 0) {
      blocks.push({ type: "p", inline: parseInline(para.join(" ")) });
      para = [];
    }
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed) {
      flushPara();
      i += 1;
      continue;
    }
    // ```kod``` (ett öppet block medan svaret strömmar tar resten av texten)
    if (trimmed.startsWith("```")) {
      flushPara();
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.trim().startsWith("```")) {
        body.push(lines[i]!);
        i += 1;
      }
      i += 1;
      blocks.push({ type: "code", text: body.join("\n") });
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(trimmed)) {
      flushPara();
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      flushPara();
      const level = Math.min(3, h[1]!.length) as 1 | 2 | 3;
      blocks.push({ type: "h", level, inline: parseInline(h[2]!) });
      i += 1;
      continue;
    }
    if (isTableStart(lines, i)) {
      flushPara();
      const head = splitRow(lines[i]!);
      const sepCells = splitRow(lines[i + 1]!);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim()) {
        const cells = splitRow(lines[i]!);
        // Lika många celler som rubriken (kortare rader fylls, längre kapas).
        rows.push(head.map((_, c) => cells[c] ?? ""));
        i += 1;
      }
      const align: Align[] = head.map((_, c) => {
        const sep = sepCells[c] ?? "";
        if (sep.endsWith(":")) return "right";
        if (sep.startsWith(":")) return "left";
        const filled = rows.map((r) => r[c]!).filter(Boolean);
        return filled.length > 0 && filled.every(looksNumeric) ? "right" : "left";
      });
      blocks.push({
        type: "table",
        head: head.map(parseInline),
        align,
        rows: rows.map((r) => r.map(parseInline)),
      });
      continue;
    }
    if (LIST_UL.test(line) || LIST_OL.test(line)) {
      flushPara();
      const ordered = !LIST_UL.test(line);
      const items: Inline[][] = [];
      const start = ordered ? Number(LIST_OL.exec(line)![1]) : 1;
      while (i < lines.length) {
        const l = lines[i]!;
        const m = ordered ? LIST_OL.exec(l) : LIST_UL.exec(l);
        if (m) {
          items.push(parseInline(ordered ? m[2]! : m[1]!));
          i += 1;
          continue;
        }
        // En indragen fortsättningsrad hör till punkten ovanför.
        if (l.trim() && /^\s{2,}\S/.test(l) && items.length > 0) {
          const last = items[items.length - 1]!;
          items[items.length - 1] = [
            ...last,
            { type: "text", text: " " },
            ...parseInline(l.trim()),
          ];
          i += 1;
          continue;
        }
        break;
      }
      blocks.push(ordered ? { type: "ol", start, items } : { type: "ul", items });
      continue;
    }
    if (trimmed.startsWith(">")) {
      flushPara();
      const body: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith(">")) {
        body.push(lines[i]!.trim().replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push({ type: "quote", inline: parseInline(body.join(" ")) });
      continue;
    }
    para.push(trimmed);
    i += 1;
  }
  flushPara();
  return blocks;
}

/** Texten utan markeringar (för skärmläsarens besked och tester). */
export function inlineText(nodes: readonly Inline[]): string {
  return nodes
    .map((n) => (n.type === "text" || n.type === "code" ? n.text : inlineText(n.children)))
    .join("");
}
