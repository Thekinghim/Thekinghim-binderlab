/** Sammanställningen till partnern som rader och som text att kopiera. Rena funktioner. */

import type { PartnerPeriod } from "@/server/payouts/partner-period";

import { dayMonth, kr, krExact, pct, plural } from "../../_components/fmt";

/** "15 december till 28 december 2026". */
export function spanText(start: string, end: string): string {
  const y = end.slice(0, 4);
  if (start === end) return `${dayMonth(end)} ${y}`;
  const first =
    start.slice(0, 4) === y ? dayMonth(start) : `${dayMonth(start)} ${start.slice(0, 4)}`;
  return `${first} till ${dayMonth(end)} ${y}`;
}

/** Skillnaden mot beloppet: "1 200 kr över", "300 kr under", "exakt". */
export function diffText(amountOre: number, targetOre: number): string {
  const d = amountOre - targetOre;
  if (Math.abs(d) < 50) return "precis beloppet";
  return `${kr(Math.abs(d))} ${d > 0 ? "över" : "under"}`;
}

/** En riktig dag, 2000-talet ("2026-12-15"). */
export function validDay(v: string): boolean {
  const d = new Date(`${v}T00:00:00Z`);
  return (
    /^20\d{2}-\d{2}-\d{2}$/.test(v) &&
    !Number.isNaN(d.getTime()) &&
    d.toISOString().slice(0, 10) === v
  );
}

export interface DocumentParties {
  readonly from: string;
  readonly to: string;
  readonly saved: boolean;
}

/**
 * Adressen (avsandare, mottagare) fyller i bolagen på underlaget när det sparade saknar
 * org.nr. Ett sparat bolag med org.nr ändras aldrig av en länk.
 */
export function withLinkParties(
  saved: DocumentParties,
  link: { readonly from: string; readonly to: string },
): DocumentParties {
  const pick = (own: string, other: string) =>
    (/\d{6}/.test(own) ? "" : other.trim().slice(0, 300)) || own;
  // Ett bolag ur inställningarna är ett förslag: där går länken före tills något är sparat.
  const from = pick(saved.saved ? saved.from : "", link.from) || saved.from;
  const to = pick(saved.saved ? saved.to : "", link.to) || saved.to;
  return { from, to, saved: saved.saved && from === saved.from && to === saved.to };
}

export interface PeriodRow {
  readonly label: string;
  readonly ore: number;
  readonly sub?: string;
}

/** Partnerns del: inköpet tillbaka och andelen av vinsten. Summerar till beloppet. */
export function partnerRows(p: PartnerPeriod): PeriodRow[] {
  return [
    ...(p.reimburses ? [{ label: "Inköpspriset för det som sålts", ore: p.reimbOre }] : []),
    {
      label: p.profitBp === null ? "Andel av vinsten" : `${pct(p.profitBp, 0)} av vinsten`,
      ore: p.profitShareOre,
    },
    ...(p.lossOre < 0 ? [{ label: "Del av förlusten som inte dras här", ore: -p.lossOre }] : []),
  ];
}

/** Från försäljning till vinsten som delas. Försäljningen minus raderna = vinsten. */
export function profitRows(p: PartnerPeriod): PeriodRow[] {
  return [
    { label: "Sålt till kunder", ore: p.soldOre, sub: plural(p.orders, "köp", "köp") },
    { label: "Inköpspris", ore: -p.reimbOre },
    { label: "Butikernas andel", ore: -p.storesOre },
    { label: "Kortavgift (ungefär)", ore: -p.feesOre },
    { label: "Återbetalningar", ore: -p.refundsOre },
    { label: "Moms att spara", ore: -p.vatOre },
  ].filter((r, i) => i === 0 || r.ore !== 0);
}

/** Belopp med ören när de finns, så att raderna summerar. */
export const signed = (ore: number) => (ore < 0 ? `−${krExact(-ore)}` : krExact(ore));

/** Det som gör beloppet osäkert. Samma text på sidan och i kopian. */
export function uncertainTexts(p: PartnerPeriod): string[] {
  return [
    ...(p.unpricedOrders > 0
      ? [`${plural(p.unpricedOrders, "köp", "köp")} saknar inköpspris, så beloppet kan bli fel.`]
      : []),
    ...(p.unknownStores > 0
      ? [
          `Andelen för ${plural(p.unknownStores, "butik", "butiker")} gick inte att räkna och står som 0 kr. Vinsten kan då vara för hög.`,
        ]
      : []),
  ];
}

/** Det partnern redan har fått, så att samma dagar inte betalas två gånger. */
export function paidTexts(p: PartnerPeriod): string[] {
  return [
    ...p.paidPayouts.map((x) =>
      x.start >= p.start && x.end <= p.end
        ? `${krExact(x.amountOre)} är redan betalt för ${spanText(x.start, x.end)}. Dra av det från beloppet.`
        : `${krExact(x.amountOre)} är redan betalt för ${spanText(x.start, x.end)}. En del av dagarna är alltså redan betalda. Välj dagar som inte krockar.`,
    ),
    ...(p.advancePaidOre > 0
      ? [
          `${krExact(p.advancePaidOre)} är redan betalt i förskott sedan ${dayMonth(p.start)}. Dra av det om det gäller samma varor.`,
        ]
      : []),
  ];
}

export function periodText(p: PartnerPeriod): string {
  // Texten skickas till partnern: antal per vara och automat, inga inköpspriser.
  const line = (r: PeriodRow) =>
    `${r.label.replace(/Inköpspris.*/, "Varor (sålda pack)")}: ${signed(r.ore)}`;
  const counts = new Map<string, number>();
  for (const t of p.titles) counts.set(t.name, (counts.get(t.name) ?? 0) + t.count);
  return [
    `Sammanställning till ${p.partnerName}`,
    spanText(p.start, p.end),
    "",
    `Del för dagarna: ${krExact(p.amountOre)}`,
    ...partnerRows(p).map(line),
    ...[...uncertainTexts(p), ...paidTexts(p)].map((t) => `OBS: ${t}`),
    "",
    "Så räknades vinsten",
    ...profitRows(p).map(line),
    `Vinst att dela: ${signed(p.profitOre)}`,
    "",
    "Per automat",
    ...p.machines.map((m) => `${m.name}: ${m.count} st`),
    "",
    "Sålda varor",
    ...[...counts].sort((a, b) => b[1] - a[1]).map(([name, n]) => `${name}: ${n} st`),
  ].join("\n");
}
