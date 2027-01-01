/**
 * Underlaget till partnern som HTML för PDF (A4): samma dokument som novemberunderlaget,
 * på svenska ("Underlag för faktura") eller engelska ("Invoice basis"). Summan överst,
 * från/till/period/automater, (engelska) hur fakturan skrivs, vinstandelen steg för steg,
 * per automat, och på nästa sida de sålda packen. Ren funktion; talen kommer färdiga ur
 * partner-period.ts.
 *
 * Novemberunderlaget utgick från Nayax utbetalning. Här väljs dagarna fritt, så vinsten räknas
 * på försäljningen minus en beräknad kortavgift (som "Vem pengarna är till"); det står i noten.
 */

import { applyBp, monthEnd, monthOf, monthStart } from "@/domain";
import { formatInt } from "@/lib/format";
import { escapeHtml as h } from "@/reports/contract-pdf";

import { INTER_CSS } from "./partner-document-font";
import type { PartnerDays } from "./partner-period";

export type DocumentLang = "sv" | "en";

/** Momsen på vinstandelen när partnerns bolag fakturerar den (en vanlig tjänst). */
const SERVICE_VAT_BP = 2_500;

const MONTHS = {
  sv: "januari februari mars april maj juni juli augusti september oktober november december",
  en: "January February March April May June July August September October November December",
} as const;

const month = (iso: string, lang: DocumentLang) =>
  MONTHS[lang].split(" ")[Number(iso.slice(5, 7)) - 1]!;
const dayOf = (iso: string) => String(Number(iso.slice(8, 10)));

/** "1–30 november 2026", "15 december 2026 – 3 januari 2027". */
export function documentSpan(start: string, end: string, lang: DocumentLang, year = true): string {
  const y = (iso: string) => (year ? ` ${iso.slice(0, 4)}` : "");
  const full = (iso: string) => `${dayOf(iso)} ${month(iso, lang)}${y(iso)}`;
  if (start === end) return full(end);
  if (monthOf(start) === monthOf(end)) return `${dayOf(start)}–${full(end)}`;
  const first =
    start.slice(0, 4) === end.slice(0, 4) ? `${dayOf(start)} ${month(start, lang)}` : full(start);
  return `${first} – ${full(end)}`;
}

/** Hela månaden: "november 2026", annars dagarna. */
function heading(p: PartnerDays, lang: DocumentLang): string {
  const m = monthOf(p.start);
  return p.start === monthStart(m) && p.end === monthEnd(m)
    ? `${month(p.start, lang)} ${p.start.slice(0, 4)}`
    : documentSpan(p.start, p.end, lang);
}

export function documentFileName(p: PartnerDays, lang: DocumentLang): string {
  const span = heading(p, lang)
    .normalize("NFD")
    .replace(/[^A-Za-z0-9]+/g, "-");
  return `${lang === "en" ? "Invoice-basis" : "Faktura-underlag"}-${span}.pdf`;
}

/** "63 360 kr", "7 584,85 kr" eller "SEK 63,360.00". Minus som tecknet −. */
export function documentMoney(ore: number, lang: DocumentLang): string {
  const abs = Math.abs(ore);
  const whole = formatInt(Math.floor(abs / 100)).replace(/\s/g, lang === "en" ? "," : "\u00a0");
  const cents = String(abs % 100).padStart(2, "0");
  const text =
    lang === "en"
      ? `SEK\u00a0${whole}.${cents}`
      : `${whole}${abs % 100 === 0 ? "" : `,${cents}`}\u00a0kr`;
  return ore < 0 ? `−${text}` : text;
}

/** "a, b och c" / "a, b and c". */
function list(items: readonly string[], lang: DocumentLang): string {
  if (items.length < 2) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} ${lang === "en" ? "and" : "och"} ${items.at(-1)}`;
}

/** Bolagstexten skrivs en gång, på svenska; förkortningarna översätts i det engelska. */
function party(text: string, lang: DocumentLang): string {
  return lang === "sv"
    ? text
    : text
        .replace(/org\.?\s?nr\.?:?/gi, "reg. no.")
        .replace(/moms(?:reg)?\.?\s?nr\.?:?/gi, "VAT no.")
        .replace(/\bSverige\b/g, "Sweden");
}

const CSS = `${INTER_CSS}
@page{size:A4;margin:10mm 14mm 8mm}
body{font-family:Inter,Arial,sans-serif;color:#14171f;font-size:10pt;margin:0}
h1{font-size:19pt;margin:0 0 2mm} .sub{color:#5b6270;margin:0 0 5mm}
.box{border:1.5px solid #1f4fd1;border-radius:3mm;padding:5mm 6mm;margin-bottom:5mm;display:flex;justify-content:space-between;align-items:center;background:#f3f6fe}
.box .lbl{font-size:10pt;color:#3b4252} .box .amt{font-size:22pt;font-weight:700;color:#1f4fd1;white-space:nowrap;margin-left:6mm}
.meta{display:grid;grid-template-columns:auto 1fr;gap:1mm 6mm;margin-bottom:4mm;font-size:9.5pt} .meta b{color:#5b6270;font-weight:600}
h2{font-size:12pt;margin:5mm 0 1.5mm;page-break-after:avoid}
table{width:100%;border-collapse:collapse;font-size:9pt} th{text-align:left;border-bottom:1.5px solid #14171f;padding:1.6mm 2mm;font-size:8.5pt;text-transform:uppercase;letter-spacing:.03em;color:#3b4252}
td{padding:1.1mm 2mm;border-bottom:.5px solid #d9dde5} .r{white-space:nowrap;text-align:right;font-variant-numeric:tabular-nums} th.r{text-align:right}
tfoot{display:table-row-group} tfoot td{font-weight:700;border-top:1.5px solid #14171f;border-bottom:none}
.s{color:#6b7280;font-size:8.5pt} .notes{margin-top:4mm;font-size:8.5pt;color:#4b5260;line-height:1.45} .notes li{margin-bottom:1mm}
tr{page-break-inside:avoid} .next{page-break-before:always;margin-top:0}
.tight td{padding-top:.55mm;padding-bottom:.55mm} .tight h2:not(.next){margin-top:3mm;margin-bottom:.5mm} .tight .sub{margin-bottom:3mm} .tight th{padding:1mm 2mm}
.tight .box{padding:3mm 6mm;margin-bottom:3mm} .tight .meta{margin-bottom:2mm;gap:.5mm 6mm} .tight .notes{margin:2mm 0;line-height:1.3} .tight .notes li{margin-bottom:.4mm}`;

/** Summan att fakturera. Momsen på vinstandelen är bara med i det engelska, som i november. */
export function documentTotals(
  p: PartnerDays,
  lang: DocumentLang,
): { readonly totalOre: number; readonly shareVatOre: number; readonly withInvoiceLines: boolean } {
  const withInvoiceLines = lang === "en" && p.profitShareOre > 0 && p.lossOre === 0;
  const shareVatOre = withInvoiceLines ? applyBp(p.profitShareOre, SERVICE_VAT_BP) : 0;
  return { totalOre: p.amountOre + shareVatOre, shareVatOre, withInvoiceLines };
}

export function partnerDocumentHtml(
  p: PartnerDays,
  parties: { readonly from: string; readonly to: string },
  lang: DocumentLang,
): string {
  const en = lang === "en";
  const t = (sv: string, english: string) => (en ? english : sv);
  const m = (ore: number) => documentMoney(ore, lang);
  const n = (v: number) => formatInt(v).replace(/\s/g, en ? "," : "\u00a0");
  const span = documentSpan(p.start, p.end, lang);
  const short = documentSpan(p.start, p.end, lang, p.start.slice(0, 4) !== p.end.slice(0, 4));
  const d = p.document;
  const bp =
    p.profitBp === null ? null : `${String(p.profitBp / 100).replace(".", en ? "." : ",")} %`;
  const { totalOre, shareVatOre, withInvoiceLines } = documentTotals(p, lang);
  const goods = p.reimbOre > 0;
  const packCount = d.packs.reduce((a, x) => a + x.count, 0);
  const packSum = d.packs.reduce((a, x) => a + x.sumOre, 0);

  const sumText = [
    ...(p.reimbOre > 0
      ? [
          `${t("Varor", "Goods")} ${m(p.reimbOre)}${withInvoiceLines ? " (margin scheme, no VAT)" : ""}`,
        ]
      : []),
    `${t("vinstandel", "profit share")} ${m(p.profitShareOre)}`,
    ...(withInvoiceLines ? [`25 % VAT ${m(shareVatOre)}`] : []),
    ...(p.lossOre < 0
      ? [
          `${t("del av förlust som inte dras här", "share of loss not deducted here")} ${m(-p.lossOre)}`,
        ]
      : []),
  ].join(" + ");

  const via = list(
    d.providers.map((x) => (x === "loomis" ? "Loomis Pay" : "Nayax")),
    lang,
  );
  const stores = d.stores
    .map(
      (x) =>
        `${x.name} ${m(x.amountOre)}${
          x.stores.length > 1
            ? ` (${x.stores.map((st) => `${st.name} ${m(st.amountOre)}`).join(", ")})`
            : ""
        }`,
    )
    .join("; ");
  const vatLabel =
    d.vatMode === "vmb"
      ? t(
          "Moms på vinstmarginalen (VMB)",
          `VAT on the profit margin (VMB, 20 % of sales minus ${p.refundsOre > 0 ? "refunds and " : ""}purchase cost)`,
        )
      : t("Moms på försäljningen", "VAT on the sales");

  const row = (label: string, ore: number, sub = "") =>
    `<tr><td>${h(label)}${sub ? `<br><span class="s">${h(sub)}</span>` : ""}</td><td class="r">${m(ore)}</td></tr>`;
  const steps = [
    row(t(`Sålt till kunder ${short}`, `Sales to customers ${short}`), p.soldOre),
    ...(p.feesOre !== 0
      ? [row(t("− Kortavgift (beräknad)", "− Card fee (estimated)"), -p.feesOre)]
      : []),
    ...(p.refundsOre !== 0
      ? [row(t("− Återbetalningar till kunder", "− Refunds to customers"), -p.refundsOre)]
      : []),
    ...(p.storesOre !== 0
      ? [
          row(
            t("− Butikernas andel enligt avtalen", "− Stores' share according to the agreements"),
            -p.storesOre,
            stores,
          ),
        ]
      : []),
    ...(p.reimburses
      ? [
          row(
            t(
              "− Inköp av sålda pack (se sålda pack)",
              "− Purchase cost of the packs sold (see packs sold)",
            ),
            -p.reimbOre,
          ),
        ]
      : []),
    ...(p.vatOre !== 0 ? [row(`− ${vatLabel}`, -p.vatOre)] : []),
  ].join("");

  const invoice = withInvoiceLines
    ? `<h2>How to write the invoice</h2>
<table><thead><tr><th>Line</th><th>Description on the invoice</th><th class="r">Amount</th><th class="r">VAT</th></tr></thead><tbody>
${goods ? `<tr><td>1</td><td>Goods – packs sold in the vending machines ${span}, as per attached basis</td><td class="r">${m(p.reimbOre)}</td><td class="r">No VAT shown (VMB)</td></tr>` : ""}
<tr><td>${goods ? 2 : 1}</td><td>Profit share ${bp ? `${bp} ` : ""}according to our cooperation agreement, ${span}</td><td class="r">${m(p.profitShareOre)}</td><td class="r">25 %: ${m(shareVatOre)}</td></tr>
</tbody><tfoot><tr><td></td><td>Total to pay</td><td class="r">${m(totalOre)}</td><td></td></tr></tfoot></table>
<ul class="notes">
${goods ? `<li><b>Line 1 (goods)</b> is sold under the Swedish margin scheme (vinstmarginalbeskattning, VMB). Do not show any VAT on this line, and include the VMB wording you normally use, e.g. <i>"Vinstmarginalbeskattning för begagnade varor"</i> or <i>"Vinstmarginalbeskattning för samlarföremål"</i>.</li>` : ""}
<li><b>Line ${goods ? 2 : 1} (profit share)</b> is a normal service between two companies: add 25 % Swedish VAT. Do not call it salary or dividend.</li>
${goods ? `<li>If your invoicing software cannot combine a VMB line and a VAT line on one invoice, send two invoices: one for the goods and one for the profit share.</li>` : ""}
<li>Attach this document as the basis for the invoice.</li>
</ul>`
    : "";

  const packDays = (x: { from: string | null; to: string | null }) =>
    x.from && x.to ? ` <span class="s">${h(documentSpan(x.from, x.to, lang, false))}</span>` : "";
  const changed = d.packs.some((x) => x.from !== null);
  const notes = [
    t(
      "Inköpspriserna är de som är registrerade i Binderlab för respektive försäljningsdag.",
      "Purchase prices are those registered in Binderlab for each day of sale.",
    ) +
      (changed
        ? t(
            " Ett pack står på flera rader när inköpspriset ändrades under perioden.",
            " A pack appears on several lines when its purchase price changed during the period.",
          )
        : ""),
    ...(d.testOrders > 0
      ? [
          t(
            `Testköp är inte medräknade (${n(d.testOrders)} st).`,
            `Test purchases are excluded (${n(d.testOrders)}).`,
          ),
        ]
      : []),
    t(
      "Vinsten räknas på försäljningen minus en beräknad kortavgift, inte på en utbetalning från kortföretaget.",
      "The profit is based on sales minus an estimated card fee, not on a payout from the card provider.",
    ),
    ...(p.reimburses && packSum !== p.reimbOre
      ? [
          t(
            `Av inköpet ${m(packSum)} betalas ${m(p.reimbOre)} tillbaka enligt avtalet, som ändrades under perioden.`,
            `Of the purchase cost ${m(packSum)}, ${m(p.reimbOre)} is reimbursed under the agreement, which changed during the period.`,
          ),
        ]
      : []),
    ...(p.unpricedOrders > 0
      ? [
          t(
            `${n(p.unpricedOrders)} köp saknar inköpspris, så beloppet kan bli fel.`,
            `${n(p.unpricedOrders)} purchases have no purchase price, so the amount may be wrong.`,
          ),
        ]
      : []),
    ...(p.unknownStores > 0
      ? [
          t(
            `Andelen för ${n(p.unknownStores)} butik(er) kunde inte räknas och står som 0 kr.`,
            `The share for ${n(p.unknownStores)} store(s) could not be calculated and is shown as 0.`,
          ),
        ]
      : []),
    ...p.paidPayouts.map((x) =>
      t(
        `${m(x.amountOre)} är redan betalt för ${documentSpan(x.start, x.end, lang)}. Det är inte avdraget här.`,
        `${m(x.amountOre)} has already been paid for ${documentSpan(x.start, x.end, lang)}. It is not deducted here.`,
      ),
    ),
    ...(p.advancePaidOre > 0
      ? [
          t(
            `${m(p.advancePaidOre)} är betalt i förskott sedan ${documentSpan(p.start, p.start, lang)}. Det är inte avdraget här. Dra av det bara om det gäller samma varor.`,
            `${m(p.advancePaidOre)} has been paid in advance since ${documentSpan(p.start, p.start, lang)}. It is not deducted here. Deduct it only if it concerns the same goods.`,
          ),
        ]
      : []),
  ];

  // Fler än fyra automater: tätare rader, så att första sidan räcker även med fakturadelen.
  const tight = withInvoiceLines && d.machines.length > 4;
  // Engelska: butikens namn (som i november), utom när två automater står i samma butik.
  const machineName = (x: (typeof d.machines)[number]) =>
    x.name === null
      ? t("Utan kopplad automat", "No machine linked")
      : en && x.store && d.machines.filter((y) => y.store === x.store).length === 1
        ? x.store
        : x.name;
  const places = [
    ...new Set(d.machines.flatMap((x) => (x.name === null ? [] : [x.store ?? x.name]))),
  ];

  const title = `${t("Underlag för faktura", "Invoice basis")} – ${heading(p, lang)}`;
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><title>${h(title)}</title><style>${CSS}</style></head><body${tight ? ' class="tight"' : ""}>
<h1>${h(title)}</h1>
<p class="sub">${t("Varor och vinstandel för", "Goods and profit share for")} ${span}</p>
<div class="box"><div><div class="lbl">${withInvoiceLines ? "Total to invoice (incl. VAT)" : t("Att fakturera totalt", "Total to invoice")}</div><div class="s">${h(sumText)}</div></div><div class="amt">${m(totalOre)}</div></div>
<div class="meta"><b>${t("Från", "From")}</b><span>${h(party(parties.from, lang))}</span><b>${t("Till", "To")}</b><span>${h(party(parties.to, lang))}</span>
<b>Period</b><span>${span}</span><b>${t("Automater", "Machines")}</b><span>${h(
    list(places, lang),
  )}${via ? ` (${t("kortköp via", "card payments via")} ${via})` : ""}</span></div>
${invoice}
<h2>${t("Vinstandel", "Profit share calculation")}${bp ? ` (${bp})` : ""}</h2>
<table><tbody>${steps}</tbody><tfoot><tr><td>${t("Vinst att dela", "Profit to share")}</td><td class="r">${m(p.profitOre)}</td></tr><tr><td>${t("Vinstandel", "Profit share")}${bp ? ` ${bp}` : ""}${withInvoiceLines ? " (excl. VAT)" : ""}</td><td class="r">${m(p.profitShareOre)}</td></tr></tfoot></table>
<h2>${t("Per automat", "Per machine")}</h2>
<table><thead><tr><th>${t("Automat", "Machine")}</th><th class="r">${t("Antal pack", "Packs sold")}</th><th class="r">${t("Inköp", "Purchase cost")}</th></tr></thead><tbody>${d.machines
    .map(
      (x) =>
        `<tr><td>${h(machineName(x))}</td><td class="r">${n(x.count)}</td><td class="r">${m(x.costOre)}</td></tr>`,
    )
    .join("")}</tbody>
<tfoot><tr><td>${t("Totalt", "Total")}</td><td class="r">${n(packCount)}</td><td class="r">${m(packSum)}</td></tr></tfoot></table>
<h2 class="next">${t("Sålda pack", "Packs sold")} ${short}</h2>
<table><thead><tr><th>Pack</th><th class="r">${t("Antal", "Qty")}</th><th class="r">${t("Inköpspris/st", "Unit cost")}</th><th class="r">${t("Summa", "Total")}</th></tr></thead><tbody>${d.packs
    .map(
      (x) =>
        `<tr><td>${h(x.name)}${packDays(x)}</td><td class="r">${n(x.count)}</td><td class="r">${x.unitOre === null ? t("saknas", "missing") : m(x.unitOre)}</td><td class="r">${x.unitOre === null ? "–" : m(x.sumOre)}</td></tr>`,
    )
    .join("")}</tbody>
<tfoot><tr><td>${t("Totalt", "Total")}</td><td class="r">${n(packCount)}</td><td></td><td class="r">${m(packSum)}</td></tr></tfoot></table>
<ul class="notes">${notes.map((x) => `<li>${h(x)}</li>`).join("")}</ul>
</body></html>`;
}
