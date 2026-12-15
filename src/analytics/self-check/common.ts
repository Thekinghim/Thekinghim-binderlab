/** Gemensamt för kontrollerna: resultatet ur fynden, och talen som text. Rent. */

import { formatKronor, formatMarginBp, MINUS, NBSP } from "@/lib/format";

import {
  CHECKS,
  MAX_FINDINGS,
  type CheckFigure,
  type CheckFinding,
  type CheckResult,
  type CheckStatus,
  type SelfCheckId,
} from "./types";

/** fail om något fynd är ett fel, warn om något är en varning, annars pass. */
export function statusOf(findings: readonly CheckFinding[]): CheckStatus {
  if (findings.some((f) => f.level === "fail")) return "fail";
  if (findings.some((f) => f.level === "warn")) return "warn";
  return "pass";
}

/** Felen först, sedan varningarna; högst MAX_FINDINGS sparas. */
export function resultOf(
  id: SelfCheckId,
  input: {
    readonly findings: readonly CheckFinding[];
    readonly summary: { readonly pass: string; readonly warn?: string; readonly fail?: string };
    readonly figures?: readonly CheckFigure[];
    readonly status?: CheckStatus;
  },
): CheckResult {
  const meta = CHECKS[id];
  const ordered = [
    ...input.findings.filter((f) => f.level === "fail"),
    ...input.findings.filter((f) => f.level === "warn"),
  ];
  const status = input.status ?? statusOf(ordered);
  const summary =
    status === "fail"
      ? (input.summary.fail ?? input.summary.pass)
      : status === "warn"
        ? (input.summary.warn ?? input.summary.pass)
        : input.summary.pass;
  return {
    id,
    status,
    title: meta.title,
    summary,
    findings: ordered.slice(0, MAX_FINDINGS),
    more: Math.max(0, ordered.length - MAX_FINDINGS),
    figures: input.figures ?? [],
    link: meta.link,
    linkLabel: meta.linkLabel,
  };
}

/** Inget att kontrollera (t.ex. ingen Awish-koppling). */
export function skipped(id: SelfCheckId, summary: string): CheckResult {
  return resultOf(id, { findings: [], summary: { pass: summary }, status: "skip" });
}

/** Kontrollen kunde inte köras (fel vid inläsningen): räknas som fel. */
export function crashed(id: SelfCheckId, message: string): CheckResult {
  return resultOf(id, {
    findings: [{ level: "fail", text: `Kontrollen kunde inte köras: ${message}` }],
    summary: { pass: "", fail: "Kontrollen kunde inte köras." },
  });
}

/**
 * Kontrollen blev inte klar inom sin tidsgräns: en varning, inte ett fel. Att den inte hann
 * säger ingenting om siffrorna (felet ligger i körningen, och nästa körning försöker igen).
 * Se escalateTimeouts: en tidsgräns som inte är ett engångsfall blir ett fel.
 */
export function timedOut(id: SelfCheckId, message: string): CheckResult {
  return {
    ...resultOf(id, {
      findings: [{ level: "warn", text: `Kontrollen hann inte bli klar: ${message}` }],
      summary: { pass: "", warn: "Kontrollen hann inte bli klar." },
    }),
    timedOut: true,
  };
}

/**
 * En tidsgräns (timedOut) är bara en varning när kontrollen gick att köra förra gången.
 * Var den ett fel förra körningen (oavsett varför, också en tidsgräns som redan var ett fel)
 * eller tog tiden slut då också, blir den ett fel: en varning stänger kontrollens larm och
 * får inte dölja ett fel som finns kvar eller en kontroll som aldrig blir klar.
 */
export function escalateTimeouts(
  checks: readonly CheckResult[],
  previous: readonly Pick<CheckResult, "id" | "status" | "timedOut">[] | null,
): CheckResult[] {
  return checks.map((c) => {
    if (!c.timedOut) return c;
    const before = previous?.find((p) => p.id === c.id);
    if (!before || (before.status !== "fail" && before.timedOut !== true)) return c;
    return {
      ...c,
      status: "fail",
      summary: "Kontrollen hann inte bli klar, inte heller förra gången.",
      findings: c.findings.map((f) => ({ ...f, level: "fail" as const })),
    };
  });
}

/** 12 480,50 kr */
export function kr(ore: number): string {
  return formatKronor(ore / 100);
}

/** 23,8 % (eller "–" utan marginal). */
export function pct(bp: number | null): string {
  return bp === null ? "–" : formatMarginBp(bp);
}

/** "1 fel", "3 fel" / "1 varning", "2 varningar" */
export function countText(n: number, one: string, many: string): string {
  return `${n}${NBSP}${n === 1 ? one : many}`;
}

/** Skillnad med tecken: "+50,00 kr", "−12,00 kr". */
export function diffKr(ore: number): string {
  const s = kr(Math.abs(ore));
  return ore < 0 ? `${MINUS}${s}` : `+${s}`;
}

/** Ental eller plural efter antalet. */
export function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}
