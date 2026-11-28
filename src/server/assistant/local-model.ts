/**
 * Lokal testmodell (ASSISTANT_PROVIDER=local, bara i development och tester). Ingen AI:
 * den väljer ett verktyg med enkla nyckelord, kör det mot riktig data via samma loop som
 * Claude API och svarar med verktygets egen sammanfattning. Svaret märks "Lokal
 * testmodell" i gränssnittet och i loggen (model = "lokal-testmodell").
 *
 * Syftet är att kunna prova hela kedjan (roller, verktyg, strömning, loggning, kontroll av
 * talen) utan nyckel till Claude API, inte att efterlikna en språkmodell.
 */

import "server-only";

import { addDays, monthEnd, type IsoDate } from "@/domain";
import { normalize } from "@/lib/fuzzy";

import { LOCAL_MODEL_NAME } from "./config";
import type { ModelClient, ModelTurnRequest } from "./model-client";
import {
  isQuestion,
  lastQuestion,
  lastToolResults,
  scriptedMessage,
  textBlock,
  toolUseBlock,
} from "./scripted";

const MONTHS = [
  "januari",
  "februari",
  "mars",
  "april",
  "maj",
  "juni",
  "juli",
  "augusti",
  "september",
  "oktober",
  "november",
  "december",
];

/** Gemener utan diakritik (även å, ä, ö), för nyckelorden nedan. */
function fold(text: string): string {
  return normalize(text).replace(/[åä]/g, "a").replace(/ö/g, "o");
}

/** "I dag är det måndag 2026-11-02" i systemprompten. */
/**
 * Systemprompten och sammanhanget i den senaste frågan (datum, sida och period ligger i
 * användarmeddelandet i v2, i systemprompten i v1).
 */
function contextText(request: ModelTurnRequest): string {
  const parts = request.system.map((b) => b.text);
  for (let i = request.messages.length - 1; i >= 0; i--) {
    const m = request.messages[i]!;
    if (!isQuestion(m)) continue;
    if (typeof m.content !== "string") {
      for (const b of m.content ?? []) if (b.type === "text") parts.push(b.text);
    }
    break;
  }
  return parts.join("\n");
}

function todayFrom(request: ModelTurnRequest): IsoDate {
  const text = contextText(request);
  return (
    /(?:I dag är det|Nu:) \S+ (\d{4}-\d{2}-\d{2})/.exec(text)?.[1] ??
    new Date().toISOString().slice(0, 10)
  );
}

/** Namnet på ett verktyg i förfrågan (serververktyg har också namn). */
function toolNameOf(t: ModelTurnRequest["tools"][number]): string {
  return "name" in t && typeof t.name === "string" ? t.name : "";
}

/** Perioden i frågan: en månad, förra veckan, i år eller de senaste 30 dagarna. */
export function periodIn(question: string, today: IsoDate): { fran: IsoDate; till: IsoDate } {
  const q = fold(question);
  const month = MONTHS.findIndex((m) => q.includes(fold(m)));
  if (month >= 0) {
    const [y, m] = today.split("-").map(Number) as [number, number];
    const year = month + 1 > m ? y - 1 : y;
    const iso = `${year}-${String(month + 1).padStart(2, "0")}`;
    return { fran: `${iso}-01`, till: monthEnd(iso) };
  }
  if (q.includes("forra veckan")) {
    const [y, m, d] = today.split("-").map(Number) as [number, number, number];
    const dow = (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7; // 0 = måndag
    const monday = addDays(today, -dow - 7);
    return { fran: monday, till: addDays(monday, 6) };
  }
  if (q.includes("i ar")) return { fran: `${today.slice(0, 4)}-01-01`, till: today };
  if (q.includes("idag") || q.includes("i dag")) return { fran: today, till: today };
  return { fran: addDays(today, -29), till: today };
}

/** Sidans period i systemprompten ("… (2026-10-04 till 2026-11-02)"), eller null. */
export function pagePeriodFrom(system: string): { fran: IsoDate; till: IsoDate } | null {
  const m = /Sidans period: [^\n]*\((\d{4}-\d{2}-\d{2}) till (\d{4}-\d{2}-\d{2})\)/.exec(system);
  return m ? { fran: m[1]!, till: m[2]! } : null;
}

/** Sant om frågan anger en period (annars gäller sidans period, om den finns). */
function hasPeriod(question: string): boolean {
  const q = fold(question);
  return (
    MONTHS.some((m) => q.includes(fold(m))) ||
    /forra veckan|i ar\b|i dag|idag|senaste|vecka|manad/.test(q)
  );
}

/** Butiken i "får Sega gubben i månaden", som den står i frågan. */
function storeIn(question: string): string | undefined {
  const m = /f[åa]r\s+(.+?)\s+(?:i månaden|i manaden|per månad|per manad|varje månad)/i.exec(
    question,
  );
  const name = m?.[1]?.trim();
  return name && !/^butikerna?$/i.test(name) ? name : undefined;
}

/** Verktyget och parametrarna för frågan, bland dem som rollen har. */
export function chooseTool(
  question: string,
  today: IsoDate,
  available: ReadonlySet<string>,
  pagePeriod: { fran: IsoDate; till: IsoDate } | null = null,
): { name: string; input: Record<string, unknown> } | null {
  const q = fold(question);
  const period = pagePeriod && !hasPeriod(question) ? pagePeriod : periodIn(question, today);
  const has = (re: RegExp) => re.test(q);
  const per = has(/butik/) ? "butik" : has(/titel|titlar|serie/) ? "titel" : "automat";
  const store = storeIn(question);
  const yesterday = addDays(today, -1);
  const candidates: Array<{ name: string; input: Record<string, unknown> } | false> = [
    // Åtgärder och minnet (bara ägare och admin har verktygen).
    has(/testkop/) && {
      name: "foresla_atgard",
      input: {
        typ: has(/avmarkera|ta bort/) ? "testkop_avmarkera" : "testkop_markera",
        belopp_kr: 1,
        ...(has(/igar|gardag/) ? { fran: yesterday, till: yesterday } : period),
      },
    },
    has(/^paminn/) && {
      name: "foresla_atgard",
      input: {
        typ: "paminnelse",
        text:
          question.replace(/^\s*påminn mig( om)?( att)?[:,]?\s*/i, "").slice(0, 300) || question,
        datum: addDays(today, 1),
        klockslag: "20:00",
      },
    },
    has(/^kom ihag|kom ihag att/) && {
      name: "spara_minne",
      input: {
        text: question.replace(/^\s*kom ihåg( att)?[:,]?\s*/i, "").slice(0, 300) || question,
        typ: "fakta",
      },
    },
    has(/synk|awish/) && { name: "synk", input: {} },
    has(/bokfor|bokslut|sie|revisor/) && { name: "bokforing", input: {} },
    has(/avtal|uppsag|villkor/) && { name: "avtal", input: {} },
    has(/varfor|forandr|gick ner|minskade|okade|tappade|jamfort/) && {
      name: "forandring",
      input: { ...period, per: per === "automat" && !has(/automat/) ? "titel" : per },
    },
    (has(/far .* (i manaden|per manad)|butikens andel|butiksandel|ersattning/) ||
      has(/far butikerna/)) && {
      name: "butiksandel",
      input: store ? { butik: store } : {},
    },
    has(/slutsal|forlorad|tomma fack/) && { name: "slutsalt", input: period },
    has(/inkopspris|forlust|saknar pris|basta marginal|samsta marginal/) && {
      name: "inkopspriser",
      input: {
        ...period,
        ...(has(/forlust/) ? { visa: "forlust" } : has(/saknar/) ? { visa: "saknar_pris" } : {}),
        ...(has(/andel|var del/) ? { visa_andel: true } : {}),
      },
    },
    has(/timme|dygnet|klockan|pa kvallen|veckodag/) && {
      name: "tid_monster",
      input: { ...period, per: has(/veckodag/) ? "veckodag" : "timme" },
    },
    has(/vart lager|centrallager|hemma|kontoret/) && { name: "vart_lager", input: {} },
    has(/besok|fylla pa forst|fyll pa forst|planera|packlista|ta med/) && {
      name: "besoksplan",
      input: {},
    },
    has(/tyst|trasig|fel pa|status|fungerar automat/) && { name: "automat_status", input: {} },
    has(/bestall|kopa in|inkop/) && { name: "inkopsforslag", input: {} },
    has(/bestall|fyll|pafyll|rackvidd|ta slut|tar slut/) && { name: "rackvidd", input: {} },
    has(/prognos|nasta vecka|framover|kommande/) && { name: "prognos", input: { vecka: 1 } },
    has(/att gora|uppgift|viktigast/) && { name: "att_gora", input: {} },
    has(/lager|kvar|saldo/) && { name: "lager", input: {} },
    has(/tjanade|vinst|lonsam|marginal|basta|samsta|mest|minst/) &&
      !has(/pack|forklara/) && { name: "lonsamhet", input: { ...period, per } },
    has(/salt|salde|pack|saljer/) && {
      name: "salda_pack",
      input: { ...period, per: per === "butik" ? "automat" : per },
    },
    has(/automater|butiker|vilka finns/) && { name: "hitta", input: {} },
    { name: "nyckeltal", input: period },
    { name: "rackvidd", input: {} },
  ];
  for (const c of candidates) {
    if (c && available.has(c.name)) return c;
  }
  return null;
}

/** Knappen som följer ett verktyg (foresla_knapp), eller null. */
export function followUpButton(
  tool: string,
  input: Record<string, unknown>,
): { typ: string; etikett: string; [k: string]: unknown } | null {
  switch (tool) {
    case "rackvidd":
    case "besoksplan":
      return { typ: "pafyllning", etikett: "Öppna påfyllning" };
    case "inkopsforslag":
      return { typ: "inkopslista", etikett: "Skapa inköpslista" };
    case "inkopspriser":
      return { typ: "sida", sida: "inkopspriser", etikett: "Gå till Inköpspriser" };
    case "butiksandel":
      return typeof input.butik === "string"
        ? { typ: "butik", butik: input.butik, etikett: `Öppna ${input.butik}` }
        : { typ: "sida", sida: "butiker", etikett: "Gå till Butiker" };
    case "forandring":
    case "lonsamhet":
      return { typ: "sida", sida: "lonsamhet", etikett: "Gå till Lönsamhet" };
    default:
      return null;
  }
}

/** Följdfrågor (chips) efter ett verktyg: sådant som testmodellen själv kan svara på. */
export function followUpQuestions(tool: string): string[] {
  switch (tool) {
    case "lonsamhet":
      return ["Och per titel?", "Varför ändrades vinsten?", "Vad ska jag beställa?"];
    case "nyckeltal":
    case "forandring":
      return ["Vilken automat tjänar mest?", "Vad ska jag göra i dag?"];
    case "rackvidd":
    case "lager":
      return ["Vad ska jag ta med?", "Vad tar slut först?"];
    case "inkopsforslag":
      return ["Vad tar slut först?", "Hur gick förra veckan?"];
    default:
      return [];
  }
}

/** Värdet i en tabellcell: text eller heltal, annars null (tabellen tar bara sådana kolumner). */
function cellText(v: unknown): string | null {
  if (typeof v === "string") return v.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
  if (typeof v === "number" && Number.isInteger(v)) return String(v);
  return null;
}

/**
 * En markdown-tabell ur det första listan med rader i resultatet (högst 8 rader, 4 kolumner),
 * så att gränssnittet kan visas med en tabell utan modellen. Bara text och heltal, ordagrant
 * ur resultatet (kontrollen av talen hittar dem i underlaget). null om det inte finns någon.
 */
export function tableFromResult(content: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }
  const queue: Array<{ v: unknown; depth: number }> = [{ v: parsed, depth: 0 }];
  while (queue.length > 0) {
    const { v, depth } = queue.shift()!;
    if (Array.isArray(v)) {
      const rows = v.filter((r): r is Record<string, unknown> => !!r && typeof r === "object");
      if (rows.length >= 2) {
        // Inga id:n eller öretal (testmodellens tabell ska se ut som modellens).
        const keys = Object.keys(rows[0]!)
          .filter((k) => !/(^id$|_id$|Id$|_ore$|Ore$)/.test(k))
          .filter((k) => rows.every((r) => cellText(r[k]) !== null))
          .filter((k) => !rows.some((r) => /^([0-9a-f]{8}-[0-9a-f]{4}-|\/)/i.test(String(r[k]))))
          .slice(0, 4);
        if (keys.length >= 2) {
          const head = keys.map((k) => {
            const t = k.replace(/_/g, " ");
            return t.charAt(0).toUpperCase() + t.slice(1);
          });
          const lines = [
            `| ${head.join(" | ")} |`,
            `|${keys.map(() => "---").join("|")}|`,
            ...rows.slice(0, 8).map((r) => `| ${keys.map((k) => cellText(r[k])).join(" | ")} |`),
          ];
          return lines.join("\n");
        }
      }
      continue;
    }
    if (v && typeof v === "object" && depth < 3) {
      for (const child of Object.values(v)) queue.push({ v: child, depth: depth + 1 });
    }
  }
  return null;
}

/** Sammanfattningen ur ett verktygsresultat (JSON från loopen). */
function summaryOf(content: string, isError: boolean): string {
  try {
    const parsed = JSON.parse(content) as { sammanfattning?: unknown; fel?: unknown };
    if (isError) return `Verktyget kunde inte svara: ${String(parsed.fel ?? "okänt fel")}`;
    return String(parsed.sammanfattning ?? "");
  } catch {
    return "";
  }
}

/** Delar texten i bitar så att strömningen syns i gränssnittet. */
async function streamText(text: string, onText: (delta: string) => void, signal?: AbortSignal) {
  const parts = text.match(/\S+\s*/g) ?? [text];
  for (const part of parts) {
    if (signal?.aborted) break;
    onText(part);
    await new Promise((resolve) => setTimeout(resolve, 12));
  }
}

/** Verktygsanropen och resultaten för den senaste frågan (efter frågan i klartext). */
function callsSinceQuestion(
  messages: ModelTurnRequest["messages"],
): Array<{ name: string; input: Record<string, unknown>; content: string; isError: boolean }> {
  let start = messages.length;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (isQuestion(m)) {
      start = i + 1;
      break;
    }
  }
  const uses = new Map<string, { name: string; input: Record<string, unknown> }>();
  const out: Array<{
    name: string;
    input: Record<string, unknown>;
    content: string;
    isError: boolean;
  }> = [];
  for (const m of messages.slice(start)) {
    if (!m.content || typeof m.content === "string") continue;
    if (m.role === "user" && isQuestion(m)) continue;
    for (const block of m.content) {
      if (block.type === "tool_use") {
        uses.set(block.id, {
          name: block.name,
          input: (block.input ?? {}) as Record<string, unknown>,
        });
      }
    }
    if (m.role === "user") {
      for (const r of lastToolResults([m])) {
        const use = uses.get(r.toolUseId);
        if (use) out.push({ ...use, content: r.content, isError: r.isError });
      }
    }
  }
  return out;
}

export function createLocalModelClient(): ModelClient {
  return {
    provider: "local",
    model: LOCAL_MODEL_NAME,
    async turn(request, onText) {
      const calls = callsSinceQuestion(request.messages);
      if (calls.length > 0) {
        // Ett förslag på knapp efter första verktyget, om verktyget har ett nästa steg.
        const first = calls[0]!;
        const button = followUpButton(first.name, first.input);
        const followups = followUpQuestions(first.name);
        const asked = calls.some((c) => c.name === "foresla_knapp");
        if (
          (button || followups.length > 0) &&
          !asked &&
          !first.isError &&
          request.tools.some((t) => toolNameOf(t) === "foresla_knapp")
        ) {
          return scriptedMessage(LOCAL_MODEL_NAME, [
            toolUseBlock("foresla_knapp", {
              ...(button ? { knappar: [button] } : {}),
              ...(followups.length > 0 ? { foljdfragor: followups } : {}),
            }),
          ]);
        }
        const used = calls.filter((c) => c.name !== "foresla_knapp");
        const lines = used.map((c) => summaryOf(c.content, c.isError)).filter(Boolean);
        if (first.name === "foresla_atgard" && !first.isError) {
          lines.push("Jag har lagt fram förslaget. Tryck Bekräfta om det stämmer.");
        }
        const table = used[0] && !used[0].isError ? tableFromResult(used[0].content) : null;
        const answer = table ? `${lines.join("\n")}\n\n${table}` : lines.join("\n");
        await streamText(answer, onText, request.signal);
        return scriptedMessage(LOCAL_MODEL_NAME, [textBlock(answer)]);
      }
      const question = lastQuestion(request.messages);
      const system = contextText(request);
      const choice = chooseTool(
        question,
        todayFrom(request),
        new Set(request.tools.map(toolNameOf)),
        pagePeriodFrom(system),
      );
      if (!choice) {
        const answer = "Den lokala testmodellen hittar inget verktyg för frågan.";
        await streamText(answer, onText, request.signal);
        return scriptedMessage(LOCAL_MODEL_NAME, [textBlock(answer)]);
      }
      return scriptedMessage(LOCAL_MODEL_NAME, [toolUseBlock(choice.name, choice.input)]);
    },
  };
}
