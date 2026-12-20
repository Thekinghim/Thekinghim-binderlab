/**
 * Samlad butiksrapport: EN rapport till en butiksägare (bolaget i Butiker → Butiksägare) för
 * alla dess valda butiker, i stället för en rapport per butik. Rapporten har en sektion per
 * butik (den vanliga butiksrapporten, uträknad som den, @/reports/store-report) och ett
 * gemensamt fakturablock: ersättningen exkl. moms för alla butiker, momsen, beloppet att
 * fakturera, det som redan är betalt per butik (bara det som gäller rapportens dagar,
 * ./store-basis `invoiceRows`) och det som är kvar att betala.
 *
 * Inga egna pengaregler: beloppen per butik är butiksrapportens, betalningarna per butik är
 * butiksrapportens, och momsen räknas med samma regel (`vatRows`) på summan. Ren modul.
 *
 * Samma regler som butiksrapporten: inga inköp, marginaler eller andra interna siffror utanför
 * butikernas egna uträkningar (assertStoreGroupSafe).
 */

import { DomainError, type IsoMonth, type Period } from "@/domain";

import {
  groupPaidRows,
  invoiceTitle,
  isRev2,
  paymentNotes,
  vatRows,
  vatSentences,
  vmbStatement,
  type BasisPayer,
  type BasisVatRow,
  type StoreBasis,
} from "./store-basis";
import { FORBIDDEN_KEY, FORBIDDEN_TEXT, type StoreReport } from "./store-report";
import { krText, monthText, isWholeMonth, periodText } from "./text";
import type { Conclusion } from "./types";

/** Bolaget som får rapporten och ersättningen (public.store_owners) när rapporten räknades. */
export interface GroupCompany {
  readonly id: string;
  /** Juridiskt namn. */
  readonly name: string;
  /** NNNNNN-NNNN. */
  readonly orgNumber: string;
  readonly vatNumber: string | null;
  /** "Gatan 1, 111 22 Ort", null = inte ifylld. */
  readonly address: string | null;
  readonly contactName: string | null;
  readonly email: string | null;
  /** E-post för leverantörsfakturor. */
  readonly invoiceEmail: string | null;
}

/** En butik i rapporten: det som står i sammanställningen överst. */
export interface GroupStoreRow {
  readonly storeId: string;
  readonly name: string;
  readonly revenueOre: number;
  readonly orders: number;
  /** Butikens ersättning (andel, provision och hyra), samma som i butikens sektion. */
  readonly compensationOre: number;
  /** Avtalet i klartext ("Provision 10 % …"). */
  readonly modelText: string;
}

/** Det gemensamma fakturablocket. */
export interface GroupInvoice {
  /** "Er faktura" med momsrad, annars "Betalning". */
  readonly title: string;
  /** Ersättning exkl. moms, moms, att fakturera, redan betalt per butik, kvar att betala. */
  readonly rows: readonly BasisVatRow[];
  /** "Inget att fakturera för …" när ersättningen är 0 kr; annars null. */
  readonly empty: string | null;
  /** Betalningarna per butik som inte räknas av helt, och momsen. */
  readonly notes: readonly string[];
}

export interface StoreGroupReport {
  readonly kind: "store_group";
  readonly month: IsoMonth;
  readonly period: Period;
  readonly company: GroupCompany;
  readonly conclusion: Conclusion;
  readonly stores: readonly GroupStoreRow[];
  readonly totals: {
    readonly revenueOre: number;
    readonly orders: number;
    readonly compensationOre: number;
  };
  /** Bolaget som betalar (vi), från butikernas underlag; null i rapporter utan underlag. */
  readonly payer: BasisPayer | null;
  /** Ersättningen är exklusive moms (momsrad i fakturablocket). */
  readonly exVat: boolean;
  /** Vårt val "Vi säljer med VMB" (./store-basis `vmbStatement` står i meningarna om momsen). */
  readonly vmb: boolean;
  readonly invoice: GroupInvoice;
  /**
   * Köp som ska betalas tillbaka till kunder, summerat för butikerna (varje butiks köp står
   * i butikens avsnitt). Ingår inte i försäljningen eller ersättningen. Saknas utan sådana köp.
   */
  readonly customerRefundsDue?: GroupCustomerRefundsDue;
}

/** Summan av butikernas köp som ska betalas tillbaka till kunder. */
export interface GroupCustomerRefundsDue {
  readonly count: number;
  readonly packs: number;
  /** Inkl. moms. */
  readonly amountOre: number;
}

/** Butikernas köp som ska betalas tillbaka till kunder, summerat; null utan sådana köp. */
export function groupCustomerRefundsDue(
  parts: readonly GroupPart[],
): GroupCustomerRefundsDue | null {
  const due = parts.flatMap((p) =>
    p.report.customerRefundsDue ? [p.report.customerRefundsDue] : [],
  );
  if (due.length === 0) return null;
  return {
    count: due.reduce((n, d) => n + d.count, 0),
    packs: due.reduce((n, d) => n + d.packs, 0),
    amountOre: due.reduce((n, d) => n + d.amountOre, 0),
  };
}

/** En butiks del: namnet och den vanliga butiksrapporten (med `basis`). */
export interface GroupPart {
  readonly name: string;
  readonly report: StoreReport;
}

function basisOf(report: StoreReport): StoreBasis | null {
  const b = report.basis;
  return isRev2(b) ? b : null;
}

/**
 * Fakturablocket för alla butiker: momsen på summan (samma regel som i butiksrapporten), det
 * som redan är betalt per butik och beloppet kvar. Det betalda visas bara när det går ihop
 * (högst beloppet att betala), annars visas blocket utan betalningarna och en mening säger
 * varför, som i butiksrapporten.
 */
export function groupInvoice(parts: readonly GroupPart[], period: Period): GroupInvoice {
  const basis = parts.map((p) => basisOf(p.report)).find((b) => b !== null) ?? null;
  const totalOre = parts.reduce((n, p) => n + p.report.compensation.totalOre, 0);
  const title = basis ? invoiceTitle(basis) : "Betalning";
  const notes: string[] = [];
  for (const p of parts) {
    const b = basisOf(p.report);
    if (!b) continue;
    for (const note of paymentNotes(b, p.report, true)) notes.push(`${p.name}: ${note}`);
  }
  if (totalOre <= 0) {
    return {
      title,
      rows: [],
      empty: `Inget att fakturera för ${periodText(period)}.`,
      notes: [...notes, ...(basis ? vatSentences(basis, totalOre) : [])],
    };
  }
  const base = basis ? vatRows(basis, totalOre) : [];
  const head: BasisVatRow[] =
    base.length > 0
      ? base
      : [{ key: "amount", label: "Er ersättning", amountOre: totalOre, strong: true }];
  const dueOre = head[head.length - 1]!.amountOre;
  // Det som redan är betalt per butik: butiksrapportens egna rader (bara rapportens dagar).
  // Spärren mot för mycket betalt gäller summan för bolaget, inte varje butik för sig: det en
  // butik fått mer än sin egen faktura är också betalt till bolaget.
  const paid: BasisVatRow[] = parts.flatMap((p) => {
    const b = basisOf(p.report);
    if (!b) return [];
    return groupPaidRows(b, p.report).map((r) => ({
      key: `${p.report.store.id}-${r.key}`,
      label: `${r.label}, ${p.name}`,
      amountOre: r.amountOre,
    }));
  });
  const paidOre = paid.reduce((n, r) => n + r.amountOre, 0);
  const vat = basis ? vatSentences(basis, totalOre) : [];
  if (paid.length === 0) return { title, rows: head, empty: null, notes: [...notes, ...vat] };
  if (paidOre > dueOre || paidOre < 0) {
    return {
      title,
      rows: head,
      empty: null,
      notes: [
        ...notes,
        `Det som redan är betalt (${krText(paidOre, "always")}) är mer än beloppet att betala och räknas inte av här.`,
        ...vat,
      ],
    };
  }
  return {
    title,
    rows: [
      ...head,
      ...paid,
      { key: "left", label: "Kvar att betala", amountOre: dueOre - paidOre, strong: true },
    ],
    empty: null,
    notes: [...notes, ...vat],
  };
}

/**
 * Den samlade rapporten av butikernas rapporter (i den ordning de ska stå). Kastar
 * `DomainError` utan butiker eller om en butik räknades för en annan period.
 */
export function buildStoreGroupReport(input: {
  readonly month: IsoMonth;
  readonly period: Period;
  readonly company: GroupCompany;
  readonly parts: readonly GroupPart[];
}): StoreGroupReport {
  const { parts, period } = input;
  if (parts.length === 0) {
    throw new DomainError("invalid_input", "Ingen av butikerna kan få en rapport för perioden.");
  }
  for (const p of parts) {
    if (p.report.period.start !== period.start || p.report.period.end !== period.end) {
      throw new DomainError("invalid_input", "Butikernas rapporter gäller olika perioder.");
    }
  }
  const stores: GroupStoreRow[] = parts.map((p) => ({
    storeId: p.report.store.id,
    name: p.name,
    revenueOre: p.report.sales.revenueOre,
    orders: p.report.sales.orders,
    compensationOre: p.report.compensation.totalOre,
    modelText: p.report.compensation.modelText,
  }));
  const totals = {
    revenueOre: stores.reduce((n, s) => n + s.revenueOre, 0),
    orders: stores.reduce((n, s) => n + s.orders, 0),
    compensationOre: stores.reduce((n, s) => n + s.compensationOre, 0),
  };
  const basis = parts.map((p) => basisOf(p.report)).find((b) => b !== null) ?? null;
  const exVat = basis !== null && basis.vatMode === "added";
  const what = isWholeMonth(period) ? monthText(input.month) : periodText(period);
  const many = stores.length === 1 ? "1 butik" : `${stores.length} butiker`;
  const conclusion: Conclusion = {
    text: `Er ersättning för ${what} är ${krText(totals.compensationOre, "always")}${exVat ? " exklusive moms" : ""}, för ${many}.`,
    ruleId: "store_group.total",
    evidence: {
      rule: "Ersättning = Σ butikernas ersättning",
      scope: { period },
      orderCount: totals.orders,
      figures: stores.map((s) => ({ label: s.name, value: s.compensationOre, unit: "ore" })),
    },
  };
  const refundsDue = groupCustomerRefundsDue(parts);
  return {
    kind: "store_group",
    month: input.month,
    period,
    company: input.company,
    conclusion,
    stores,
    totals,
    payer: basis?.payer ?? null,
    exVat,
    vmb: basis?.vmb === true,
    invoice: groupInvoice(parts, period),
    ...(refundsDue ? { customerRefundsDue: refundsDue } : {}),
  };
}

/**
 * Samma kontroll som butiksrapportens (`assertStoreReportSafe`) för det samlade bladet: inga
 * förbjudna nycklar eller ord. Namn (bolag, butiker, vårt företag och avtalen) skrivs av
 * människor och undantas, också där de citeras i andra texter. Butikernas egna sektioner
 * kontrolleras när de räknas. Kastar `DomainError` vid fynd.
 */
export function assertStoreGroupSafe(report: StoreGroupReport): void {
  const names = [
    report.company.name,
    report.company.contactName ?? "",
    ...report.stores.map((s) => s.name),
    report.payer?.name ?? "",
    report.payer?.brand ?? "",
  ]
    .filter((n) => n.length > 0)
    .sort((a, b) => b.length - a.length);
  // Den fasta VMB-texten (bara när valet är på) är det enda stället skatteregelns namn får stå.
  const vmb = report.vmb && report.payer ? vmbStatement(report.payer.name) : null;
  const withoutNames = (text: string) =>
    names.reduce((t, n) => t.split(n).join(" "), vmb ? text.split(vmb).join(" ") : text);
  const human = (path: string) =>
    path.startsWith("rapport.company.") ||
    path.startsWith("rapport.payer.") ||
    path.endsWith(".name") ||
    path.endsWith(".modelText") ||
    // Avtalets villkor i klartext står också i butikens sektion (vinstdelning är ett avtal).
    path.startsWith("rapport.conclusion.evidence.figures");
  const walk = (value: unknown, path: string): void => {
    if (typeof value === "string") {
      if (!human(path) && FORBIDDEN_TEXT.test(withoutNames(value))) {
        throw new DomainError(
          "invalid_input",
          `Den samlade rapporten innehåller otillåten text i ${path}.`,
        );
      }
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((v, i) => walk(v, `${path}[${i}]`));
      return;
    }
    if (value !== null && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) {
        if (FORBIDDEN_KEY.test(k)) {
          throw new DomainError(
            "invalid_input",
            `Den samlade rapporten innehåller otillåtet fält ${path}.${k}.`,
          );
        }
        walk(v, `${path}.${k}`);
      }
    }
  };
  walk(report, "rapport");
}
