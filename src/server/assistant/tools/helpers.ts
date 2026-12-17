/**
 * Hjälpverktygen för det som är svårt att räkna rätt i SQL (docs/assistent-v2-plan.md,
 * avsnitt 3): dagsläget med prognos, prognos för ett datum, butikens resultat enligt avtalet,
 * prissimulering, takten i automaten och en räknare.
 *
 * Talen räknas av domänen (src/domain/intraday.ts, machine-pace.ts, price-simulation.ts,
 * profitability) med data som läses som användaren (RLS). Testköp räknas aldrig. Inget av
 * verktygen finns i en demoorganisation (ToolContext.demo).
 */

import "server-only";

import { sql } from "drizzle-orm";
import { z } from "zod";

import {
  addDays,
  CUSTOMER_PRICE_SHARE_FROM,
  daysBetween,
  profitability,
  storeCompensation,
  type IsoDate,
  type Period,
} from "@/domain";
import { forecastToDate, intradaySales, type IntradayOrder } from "@/domain/intraday";
import { machinePace } from "@/domain/machine-pace";
import { currentPriceEconomics, perOrderSplit, salePriceEffect } from "@/domain/price-simulation";
import { withUserDbFor } from "@/server/access";
import { loadDomainInputFor } from "@/server/data/core/loaders";
import { ALL_ROLES, ECONOMY_ROLES } from "@/server/data/core/types";

import { evaluateExpression } from "./calculator";
import {
  count,
  defineTool,
  kr,
  krExact,
  pct,
  periodText,
  resolveOne,
  resolveScope,
  resolveTitle,
  scopeSchema,
  ToolInputError,
  type ToolContext,
} from "./common";
import { coverageTool } from "./stock";

const WEEKDAYS = ["måndag", "tisdag", "onsdag", "torsdag", "fredag", "lördag", "söndag"];

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Datum skrivs ÅÅÅÅ-MM-DD.")
  .describe("Datum ÅÅÅÅ-MM-DD.");

/** Inte i demon (ingen fri analys, inga kronor utöver de fasta verktygen). */
const notDemo = (ctx: Pick<ToolContext, "demo">) => ctx.demo !== true;

/** Minuter efter midnatt i tidszonen. */
export function localMinute(now: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const h = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const m = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return h * 60 + m;
}

function clock(minute: number): string {
  if (minute >= 1440) return "24:00";
  return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
}

function weekdayOf(date: IsoDate): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return WEEKDAYS[(new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7]!;
}

function canonicalTitle(ctx: {
  titles: ReadonlyArray<{ id: string; mergedIntoId: string | null }>;
}) {
  const merged = new Map(ctx.titles.map((t) => [t.id, t.mergedIntoId]));
  return (id: string | null) => (id ? (merged.get(id) ?? null) || id : null);
}

/** Order utan testköp med lokal minut, för dagarna (eller perioden). */
async function loadIntradayOrders(
  ctx: ToolContext,
  where: { dates?: readonly IsoDate[]; from?: IsoDate; to?: IsoDate },
): Promise<IntradayOrder[]> {
  const org = ctx.viewer.organization.id;
  const tz = ctx.timeZone;
  const rows = await withUserDbFor(ctx.viewer.user, async (tx) =>
    Array.from(
      await tx.execute(sql`
        select o.business_date::text as d,
               (extract(hour from o.ordered_at at time zone ${tz}) * 60
                 + extract(minute from o.ordered_at at time zone ${tz}))::int as m,
               o.amount_ore::bigint as a,
               o.machine_id::text as machine_id,
               o.title_id::text as title_id
        from public.orders o
        where o.organization_id = ${org}::uuid
          and o.test_purchase_at is null
          ${where.dates ? sql`and o.business_date = any(${`{${where.dates.join(",")}}`}::date[])` : sql``}
          ${where.from ? sql`and o.business_date >= ${where.from}::date` : sql``}
          ${where.to ? sql`and o.business_date <= ${where.to}::date` : sql``}`),
    ),
  );
  return rows.map((r) => {
    const row = r as Record<string, unknown>;
    return {
      businessDate: String(row.d),
      minute: Number(row.m),
      amountOre: Number(row.a),
      machineId: (row.machine_id as string | null) ?? null,
      titleId: (row.title_id as string | null) ?? null,
    };
  });
}

// ---------------------------------------------------------------------------
// dagslage
// ---------------------------------------------------------------------------

const intradayInput = z
  .object({
    datum: isoDate.optional().describe("Dagen, ÅÅÅÅ-MM-DD. Standard i dag."),
    automat: scopeSchema.automat,
    butik: scopeSchema.butik,
    veckor: z
      .number()
      .int()
      .min(1)
      .max(12)
      .optional()
      .describe(
        "Antal tidigare veckor (samma veckodag) att jämföra med. Standard 4. 'Förra lördagen' = 1.",
      ),
  })
  .strict();

export const intradayTool = defineTool({
  name: "dagslage",
  title: "Dagsläget",
  label: (input) => (input.datum ? `Dagsläget ${input.datum}` : "Dagsläget i dag"),
  description:
    "Hur dagen går: order och kronor hittills i dag fram till klockslaget nu, jämfört med samma veckodag de N föregående veckorna FRAM TILL SAMMA KLOCKSLAG och för hela dagen, per automat. Prognos för hela dagen med intervall (andelsmetoden: hittills ÷ andelen av dagens försäljning som historiskt låg före klockslaget; intervallet = lägsta–högsta veckan) och en mening om metoden. Plus mest sålda titlar i dag och vad som snart tar slut. Testköp räknas aldrig. Använd för 'hur har försäljningen gått idag', 'jämför med förra lördagen', 'vad slutar vi på idag'.",
  roles: ECONOMY_ROLES,
  available: notDemo,
  input: intradayInput,
  async run(ctx: ToolContext, input) {
    const date = input.datum ?? ctx.today;
    if (date > ctx.today) throw new ToolInputError("Dagen har inte börjat än.");
    const weeks = input.veckor ?? 4;
    const nowMinute = date === ctx.today ? localMinute(ctx.now, ctx.timeZone) : 1440;
    const master = await ctx.master();
    const scope = await resolveScope(ctx, input);
    const canonical = canonicalTitle(master);
    const dates = [date, ...Array.from({ length: weeks }, (_, i) => addDays(date, -7 * (i + 1)))];
    const storeMachines = scope.store
      ? new Set(
          master.placements.filter((p) => p.storeId === scope.store!.id).map((p) => p.machineId),
        )
      : null;
    const orders = (await loadIntradayOrders(ctx, { dates }))
      .filter((o) => !scope.machine || o.machineId === scope.machine.id)
      .filter((o) => !storeMachines || (o.machineId !== null && storeMachines.has(o.machineId)))
      .map((o) => ({ ...o, titleId: canonical(o.titleId) }));
    const r = intradaySales({ orders, date, nowMinute, weeks, topTitles: 5 });
    const machineName = (id: string | null) => {
      const m = master.machines.find((x) => x.id === id);
      return m ? `${m.name} (${m.code})` : "okänd automat";
    };
    const titleName = (id: string | null) =>
      master.titles.find((t) => t.id === id)?.name ?? "okänd titel";
    const at = clock(nowMinute);
    const weekRows = r.weeks.map((w) => ({
      datum: w.date,
      veckodag: weekdayOf(w.date),
      [`tillKl${at.replace(":", "")}`]: { order: w.toNow.orders, kr: kr(w.toNow.amountOre) },
      helaDagen: { order: w.wholeDay.orders, kr: kr(w.wholeDay.amountOre) },
      tillKlOre: w.toNow.amountOre,
      helaDagenOre: w.wholeDay.amountOre,
      andelForeKlockslaget: w.shareBeforeBp === null ? "–" : pct(w.shareBeforeBp),
    }));
    const f = r.forecast;
    const method =
      f?.method === "andel"
        ? `Hittills ÷ andelen av dagens försäljning som låg före kl. ${at} samma veckodag (median av ${f.basis} veckor); intervallet är lägsta–högsta veckan.`
        : f?.method === "tillagg"
          ? `Hittills + det som brukar säljas efter kl. ${at} samma veckodag (median av ${f.basis} veckor); intervallet är lägsta–högsta veckan.`
          : f?.method === "klar"
            ? "Dagen är slut: prognosen är utfallet."
            : "Ingen prognos: inga jämförelsedagar med försäljning.";
    let lowStock: unknown = null;
    if (date === ctx.today) {
      try {
        const cov = await coverageTool.run(ctx, {
          ...(scope.machine ? { automat: scope.machine.id } : {}),
          antal: 5,
        });
        lowStock = { sammanfattning: cov.summary, rader: cov.figures };
      } catch {
        lowStock = null;
      }
    }
    const first = r.weeks[0];
    return {
      summary: `${weekdayOf(date)} ${date} till kl. ${at}: ${count(r.today.orders)} order, ${kr(r.today.amountOre)}${first ? `; ${first.date} samma tid ${kr(first.toNow.amountOre)}` : ""}${f ? `. Prognos hela dagen ${kr(f.amountOre)} (${kr(f.lowOre)}–${kr(f.highOre)})` : ""}.`,
      data: {
        datum: date,
        veckodag: weekdayOf(date),
        klockslag: at,
        hittills: { order: r.today.orders, kr: kr(r.today.amountOre), ore: r.today.amountOre },
        jamforelse: weekRows,
        prognos: f
          ? {
              kr: kr(f.amountOre),
              ore: f.amountOre,
              intervall: `${kr(f.lowOre)}–${kr(f.highOre)}`,
              lagstOre: f.lowOre,
              hogstOre: f.highOre,
              order: f.orders,
              orderIntervall: `${f.ordersLow}–${f.ordersHigh}`,
              metod: method,
            }
          : { metod: method },
        perAutomat: r.byMachine.map((m) => ({
          automat: machineName(m.machineId),
          hittills: { order: m.today.orders, kr: kr(m.today.amountOre) },
          jamforelse: m.weeks.map((w) => ({
            datum: w.date,
            tillKlockslaget: kr(w.toNow.amountOre),
            helaDagen: kr(w.wholeDay.amountOre),
            orderTillKlockslaget: w.toNow.orders,
            orderHelaDagen: w.wholeDay.orders,
          })),
          prognos: m.forecast
            ? `${kr(m.forecast.amountOre)} (${kr(m.forecast.lowOre)}–${kr(m.forecast.highOre)})`
            : "–",
        })),
        toppTitlar: r.topTitles.map((t) => ({
          titel: titleName(t.titleId),
          order: t.orders,
          kr: kr(t.amountOre),
        })),
        snartSlut: lowStock,
        anmarkning: "Testköp räknas inte. 'Samma tid' = samma klockslag samma veckodag.",
      },
      figures: [
        { label: `Hittills (kl. ${at})`, value: kr(r.today.amountOre) },
        ...(first ? [{ label: `${first.date} samma tid`, value: kr(first.toNow.amountOre) }] : []),
        ...(f ? [{ label: "Prognos hela dagen", value: kr(f.amountOre) }] : []),
      ],
      links: [{ label: "Order", href: `/order?from=${date}&to=${date}` }],
    };
  },
});

// ---------------------------------------------------------------------------
// prognos_datum
// ---------------------------------------------------------------------------

const dateForecastInput = z
  .object({
    till: isoDate.describe("Sista dagen i prognosen (i dag eller senare), ÅÅÅÅ-MM-DD."),
    fran: isoDate
      .optional()
      .describe(
        "Första dagen i summan (t.ex. månadens första dag för 'totalen för november'). Standard i dag.",
      ),
    automat: scopeSchema.automat,
    veckor: z.number().int().min(1).max(12).optional().describe("Veckor bakåt. Standard 4."),
  })
  .strict();

export const dateForecastTool = defineTool({
  name: "prognos_datum",
  title: "Prognos till ett datum",
  label: (input) => `Prognos till ${input.till}`,
  description:
    "Prognos för försäljningen (kronor) en viss dag och summerat fram till ett datum: per automat snittet för veckodagen de senaste veckorna (bara dagar automaten var aktiv), plus det som redan sålts från 'fran'. Intervall = lägsta–högsta veckan per veckodag. Använd för 'vad blir totalen den 15 december', 'räkna till den 10', 'vad landar november på'.",
  roles: ECONOMY_ROLES,
  available: notDemo,
  input: dateForecastInput,
  async run(ctx: ToolContext, input) {
    if (input.till < ctx.today) {
      throw new ToolInputError("Datumet har redan varit: använd sql_fraga eller nyckeltal.");
    }
    if (daysBetween(ctx.today, input.till) > 120) {
      throw new ToolInputError("Prognosen räcker högst 120 dagar framåt.");
    }
    const from = input.fran && input.fran <= ctx.today ? input.fran : ctx.today;
    const weeks = input.veckor ?? 4;
    const master = await ctx.master();
    const machine = input.automat ? resolveOne(master.machines, input.automat, "automat") : null;
    const historyStart = addDays(ctx.today, -7 * weeks - 7);
    const orders = (
      await loadIntradayOrders(ctx, {
        from: from < historyStart ? from : historyStart,
        to: ctx.today,
      })
    ).filter((o) => !machine || o.machineId === machine.id);
    const machines = master.machines
      .filter((m) => !m.isExample && !m.isTest && (!machine || m.id === machine.id))
      .map((m) => ({
        id: m.id,
        activeFrom: m.activeFrom ?? "2000-01-01",
        activeTo: m.activeTo ?? (m.archived ? ctx.today : null),
      }));
    const r = forecastToDate({ orders, machines, today: ctx.today, from, to: input.till, weeks });
    const name = (id: string) => {
      const m = master.machines.find((x) => x.id === id);
      return m ? `${m.name} (${m.code})` : id;
    };
    return {
      summary: `${from}–${input.till}: prognos ${kr(r.totalOre)} (${kr(r.totalLowOre)}–${kr(r.totalHighOre)}), varav sålt hittills ${kr(r.soldBeforeTodayOre + r.soldTodayOre)}.`,
      data: {
        fran: from,
        till: input.till,
        totalt: kr(r.totalOre),
        totaltOre: r.totalOre,
        intervall: `${kr(r.totalLowOre)}–${kr(r.totalHighOre)}`,
        saltForeIdag: kr(r.soldBeforeTodayOre),
        saltIdag: kr(r.soldTodayOre),
        sistaDagen: r.lastDay
          ? {
              datum: r.lastDay.date,
              veckodag: weekdayOf(r.lastDay.date),
              kr: kr(r.lastDay.amountOre),
              intervall: `${kr(r.lastDay.lowOre)}–${kr(r.lastDay.highOre)}`,
              order: r.lastDay.orders,
            }
          : null,
        dagar: r.days.slice(0, 40).map((d) => ({
          datum: d.date,
          veckodag: weekdayOf(d.date),
          kr: kr(d.amountOre),
          intervall: `${kr(d.lowOre)}–${kr(d.highOre)}`,
        })),
        perAutomat: r.byMachine.map((m) => ({ automat: name(m.machineId), kr: kr(m.amountOre) })),
        metod: `Snitt per automat och veckodag de senaste ${weeks} veckorna (bara dagar automaten var aktiv); i dag räknas minst det som redan sålts. Intervall = lägsta–högsta veckan.`,
      },
      figures: [
        { label: `Prognos ${from}–${input.till}`, value: kr(r.totalOre) },
        { label: "Intervall", value: `${kr(r.totalLowOre)}–${kr(r.totalHighOre)}` },
      ],
      links: [{ label: "Prognos & inköp", href: "/prognos" }],
    };
  },
});

// ---------------------------------------------------------------------------
// butik_resultat
// ---------------------------------------------------------------------------

const storeResultInput = z
  .object({
    butik: z.string().min(1).max(100).describe("Butiken: namn eller id (eller en automats kod)."),
    fran: isoDate.describe("Periodens första dag."),
    till: isoDate.describe("Periodens sista dag (senast i dag)."),
    jamfor_fran: isoDate.optional().describe("Jämförelseperiodens första dag."),
    jamfor_till: isoDate.optional().describe("Jämförelseperiodens sista dag."),
  })
  .strict();

function storeRow(
  data: Awaited<ReturnType<typeof loadDomainInputFor>>["current"],
  storeId: string,
  period: Period,
) {
  const row = profitability(data, "store").rows.find((r) => r.kind === "item" && r.key === storeId);
  const days = daysBetween(period.start, period.end) + 1;
  if (!row) return null;
  const profit = row.profitAfterShareOre;
  // Det butiken faktiskt får (provision på alla order, även utan inköpspris, + hyra): samma
  // tal som "Till butiken" på butikssidan och i avräkningen.
  const toStoreOre =
    storeCompensation(data).stores.find((c) => c.storeId === storeId)?.totalOre ?? 0;
  // Intäkten som på butikssidan (revenueOf): alla order, även de utan inköpspris.
  const allRevenueOre = row.revenueOre + row.unpricedRevenueOre;
  return {
    row,
    days,
    profitPerDayOre: Math.round(profit / days),
    data: {
      period: `${period.start}–${period.end}`,
      dagar: days,
      order: row.orders,
      intakt: kr(allRevenueOre),
      intaktOre: allRevenueOre,
      intaktMedInkopspris: kr(row.revenueOre),
      betaltInklMoms: kr(row.grossOre),
      inkop: kr(row.costOre),
      inkopOre: row.costOre,
      avgifter: kr(row.feesOre),
      vmbMoms: kr(row.vmbVatOre),
      vinstForeButikensAndel: kr(row.profitBeforeShareOre),
      vinstForeButikensAndelOre: row.profitBeforeShareOre,
      butikensAndel: kr(row.compensationOre),
      butikensAndelOre: row.compensationOre,
      varavHyra: kr(row.rentOre),
      tillButiken: kr(toStoreOre),
      tillButikenOre: toStoreOre,
      varDel: kr(profit),
      varDelOre: profit,
      marginalVarDel: pct(row.marginAfterShareBp),
      marginalForeAndel: pct(row.marginBeforeShareBp),
      varDelPerDag: krExact(Math.round(profit / days)),
      orderUtanInkopspris: row.unpricedOrders,
    },
  };
}

export const storeResultTool = defineTool({
  name: "butik_resultat",
  title: "Butikens resultat",
  label: (input) => `Resultat för ${input.butik}`,
  description:
    "Resultatet för en butik enligt dess avtal, räknat som Lönsamhet och avräkningen: intäkt, inköp (priset som gällde på orderdagen), avgifter, vinst före butikens andel, butikens andel enligt avtalet (vinstdelning efter kostnader; från 1 nov. 2026 räknas butikens andel med pris mot kund som inköp), hyra, vår del, marginal på vår del, vår del per dag och antal pack. Med jämförelseperiod: samma tal och en uppdelning av varför vår del ändrades (volym, pris per pack, inköp per pack, butikens andel). Använd för 'vad är butik X:s vinstmarginal 14 nov–idag, bättre än 14 okt–14 nov?'.",
  roles: ECONOMY_ROLES,
  available: notDemo,
  input: storeResultInput,
  async run(ctx: ToolContext, input) {
    const master = await ctx.master();
    let store = master.stores.find((s) => s.id === input.butik) ?? null;
    if (!store) {
      const m = master.machines.find(
        (x) => x.code.toLowerCase() === input.butik.trim().toLowerCase(),
      );
      if (m?.storeId) store = master.stores.find((s) => s.id === m.storeId) ?? null;
    }
    store ??= resolveOne(master.stores, input.butik, "butik");
    const clampEnd = (d: IsoDate) => (d > ctx.today ? ctx.today : d);
    const period: Period = { start: input.fran, end: clampEnd(input.till) };
    if (period.start > period.end)
      throw new ToolInputError("Perioden börjar efter att den slutar.");
    const compare: Period | null =
      input.jamfor_fran && input.jamfor_till
        ? { start: input.jamfor_fran, end: clampEnd(input.jamfor_till) }
        : null;
    const data = await loadDomainInputFor(
      ctx.viewer,
      { period, compare, storeId: store.id, vmb: ctx.vmb, storeShare: true },
      ctx.now,
    );
    const now = storeRow(data.current, store.id, period);
    const before = compare && data.previous ? storeRow(data.previous, store.id, compare) : null;
    let why: unknown = null;
    if (now && before && now.row.orders > 0 && before.row.orders > 0) {
      const per = (v: number, n: number) => v / n;
      const a = before.row;
      const b = now.row;
      const nA = a.orders;
      const nB = b.orders;
      // Uppdelning av förändringen i vår del: volym (antal pack × gammal vår del per pack) och
      // förändringen per pack uppdelad på intäkt, inköp, avgifter och butikens andel.
      const ourA = per(a.profitAfterShareOre, nA);
      why = {
        volym: kr(Math.round((nB - nA) * ourA)),
        intaktPerPack: kr(Math.round((per(b.revenueOre, nB) - per(a.revenueOre, nA)) * nB)),
        inkopPerPack: kr(Math.round(-(per(b.costOre, nB) - per(a.costOre, nA)) * nB)),
        avgifterOchVmb: kr(
          Math.round(-(per(b.feesOre + b.vmbVatOre, nB) - per(a.feesOre + a.vmbVatOre, nA)) * nB),
        ),
        butikensAndel: kr(
          Math.round(-(per(b.compensationOre, nB) - per(a.compensationOre, nA)) * nB),
        ),
        forklaring:
          "Hur mycket varje del ändrade vår del (kronor, + = bättre för oss). Volym = fler/färre pack med förra periodens vår del per pack; resten är ändringen per pack gånger antalet pack nu.",
      };
    }
    const crossesRule =
      period.start < CUSTOMER_PRICE_SHARE_FROM ||
      (compare !== null && compare.start < CUSTOMER_PRICE_SHARE_FROM);
    return {
      summary: now
        ? `${store.name} ${periodText(period)}: vår del ${kr(now.row.profitAfterShareOre)}, marginal ${pct(now.row.marginAfterShareBp)}, ${krExact(now.profitPerDayOre)} per dag${before ? `; jämförelse ${kr(before.row.profitAfterShareOre)}, ${pct(before.row.marginAfterShareBp)}, ${krExact(before.profitPerDayOre)} per dag` : ""}.`
        : `${store.name}: ingen försäljning ${periodText(period)}.`,
      data: {
        butik: store.name,
        period: now?.data ?? { period: `${period.start}–${period.end}`, order: 0 },
        jamforelse: before?.data ?? null,
        varfor: why,
        regel: crossesRule
          ? `Från ${CUSTOMER_PRICE_SHARE_FROM} räknas butikens andel vid vinstdelning med pris mot kund som inköp (vår del räknas fortfarande på vårt pris). Perioderna ligger delvis före datumet, så andelen räknas olika i dem.`
          : `Butikens andel vid vinstdelning räknas med pris mot kund som inköp (från ${CUSTOMER_PRICE_SHARE_FROM}).`,
        anmarkning:
          "Vår del = vinst före andel − butikens andel (inklusive hyra). Testköp räknas inte. Order utan inköpspris räknas i intäkten men inte i vinsten, marginalen eller butikens andel; tillButiken är vad butiken faktiskt får (provision på alla order + hyra, som avräkningen).",
      },
      figures: [
        ...(now
          ? [
              { label: "Vår del", value: kr(now.row.profitAfterShareOre) },
              { label: "Marginal (vår del)", value: pct(now.row.marginAfterShareBp) },
            ]
          : []),
        ...(before
          ? [{ label: "Jämförelse, vår del", value: kr(before.row.profitAfterShareOre) }]
          : []),
      ],
      links: [
        {
          label: store.name,
          href: `/butiker/${store.id}?from=${period.start}&to=${period.end}`,
        },
      ],
    };
  },
});

// ---------------------------------------------------------------------------
// prissimulering
// ---------------------------------------------------------------------------

const priceSimInput = z
  .object({
    titlar: z
      .array(
        z
          .object({
            titel: z.string().min(1).max(200),
            nytt_pris_kr: z
              .number()
              .min(0)
              .max(10_000)
              .optional()
              .describe("Nytt försäljningspris mot kund (kr inkl. moms)."),
            inkop_kr: z
              .number()
              .min(0)
              .max(10_000)
              .optional()
              .describe("Tänkt inköpspris (kr) i stället för det inmatade."),
          })
          .strict(),
      )
      .min(1)
      .max(10),
    butik: scopeSchema.butik,
    dagar: z
      .number()
      .int()
      .min(7)
      .max(90)
      .optional()
      .describe("Underlagets längd i dagar. Standard 30."),
  })
  .strict();

function mostCommon(values: readonly number[]): number | null {
  const counts = new Map<number, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best: number | null = null;
  let n = 0;
  for (const [v, c] of counts)
    if (c > n || (c === n && best !== null && v > best)) [best, n] = [v, c];
  return best;
}

export const priceSimulationTool = defineTool({
  name: "prissimulering",
  title: "Prissimulering",
  label: (input) => `Prissimulering: ${input.titlar.map((t) => t.titel).join(", ")}`,
  description:
    "Vad ett nytt försäljningspris eller ett annat inköpspris gör, per titel, räknat som Inköpspriser (kortavgift, VMB, butikens andel enligt avtalen, dagens inköpspris): nuvarande pris (vanligaste), kvar per pack före butikens andel, butikens andel och vår del per pack före och efter, marginal, försäljning senaste 14 och 30 dagarna, effekten på vår del med samma antal pack och hur många pack som behövs efter ändringen för samma vår del. Använd för 'vilka packs kan vi sänka till black weekend', 'vad blir marginalen efter sänkningen', 'inköp 233 kr, vad ska vi sälja för?'. Marknadspriser finns inte här (webbsökning).",
  roles: ECONOMY_ROLES,
  available: notDemo,
  input: priceSimInput,
  async run(ctx: ToolContext, input) {
    const days = input.dagar ?? 30;
    const period: Period = { start: addDays(ctx.today, -(days - 1)), end: ctx.today };
    const scope = await resolveScope(ctx, { butik: input.butik });
    const data = await loadDomainInputFor(
      ctx.viewer,
      { period, compare: null, storeId: scope.store?.id ?? null, vmb: ctx.vmb, storeShare: true },
      ctx.now,
    );
    const master = await ctx.master();
    const rows = input.titlar.map((t) => {
      const title = resolveTitle(master, t.titel);
      const own = data.current.orders.filter((o) => o.titleId === title.id && o.amountOre > 0);
      const last14 = own.filter((o) => o.businessDate >= addDays(ctx.today, -13)).length;
      const fromOre = mostCommon(own.map((o) => o.amountOre));
      let base = data.current;
      if (t.inkop_kr !== undefined) {
        const unitCostOre = Math.round(t.inkop_kr * 100);
        const current = base.prices
          .filter((p) => p.titleId === title.id)
          .sort((a, b) => (a.validFrom < b.validFrom ? -1 : 1))
          .at(-1);
        base = {
          ...base,
          prices: [
            ...base.prices.filter((p) => p.titleId !== title.id),
            {
              titleId: title.id,
              unitCostOre,
              customerPriceOre: current?.customerPriceOre ?? null,
              validFrom: addDays(period.start, -400),
            },
          ],
        };
      }
      const econ = currentPriceEconomics({ ...base, titleIds: [title.id] }).find(
        (e) => e.titleId === title.id,
      );
      const split = perOrderSplit(econ ?? null);
      const toOre = t.nytt_pris_kr !== undefined ? Math.round(t.nytt_pris_kr * 100) : null;
      const effect = toOre !== null ? salePriceEffect(base, title.id, fromOre, toOre, null) : null;
      const same =
        effect && effect.shareAfterOre && effect.shareAfterOre > 0 && effect.shareBeforeOre !== null
          ? Math.ceil((effect.orders * effect.shareBeforeOre) / effect.shareAfterOre)
          : null;
      const fmt = (v: number | null) => (v === null ? "–" : krExact(v));
      return {
        titel: title.name,
        nuvarandePris: fromOre === null ? "ingen försäljning" : krExact(fromOre),
        inkop: econ?.currentUnitCostOre != null ? krExact(econ.currentUnitCostOre) : "saknas",
        tanktInkop: t.inkop_kr !== undefined,
        salda14Dagar: last14,
        [`salda${days}Dagar`]: own.length,
        nu: {
          kvarPerPackForeAndel: fmt(split.leftBeforeOre),
          butikensAndelPerPack: fmt(split.storeShareOre),
          varDelPerPack: fmt(split.leftOre),
          marginal: econ ? pct(econ.marginBp) : "–",
        },
        ...(effect && toOre !== null
          ? {
              nyttPris: krExact(toOre),
              efter: {
                kvarPerPackForeAndel: fmt(effect.afterOre),
                varDelPerPack: fmt(effect.shareAfterOre),
                butikensAndelPerPack:
                  effect.afterOre !== null && effect.shareAfterOre !== null
                    ? krExact(effect.afterOre - effect.shareAfterOre)
                    : "–",
              },
              effektVarDelSammaAntal:
                effect.shareMonthlyDeltaOre === null ? "–" : kr(effect.shareMonthlyDeltaOre),
              packForSammaVarDel: same,
              packIUnderlaget: effect.orders,
            }
          : {}),
      };
    });
    const first = rows[0]!;
    return {
      summary: `${rows.length === 1 ? first.titel : `${rows.length} titlar`}: vår del per pack nu ${first.nu.varDelPerPack}${"efter" in first && first.efter ? `, efter ${(first.efter as { varDelPerPack: string }).varDelPerPack}` : ""}.`,
      data: {
        underlag: `${period.start}–${period.end}${scope.store ? `, ${scope.store.name}` : ", alla butiker"}`,
        titlar: rows,
        anmarkning:
          "Kvar per pack före andel = pris exkl. moms − inköp − avgifter (och VMB om på). Vår del = efter butikens andel enligt avtalen (från 1 nov. 2026 räknas butikens andel vid vinstdelning med pris mot kund). Effekten räknas med samma antal pack som i underlaget.",
      },
      figures: rows.slice(0, 4).map((r) => ({ label: r.titel, value: r.nu.varDelPerPack })),
      links: [{ label: "Inköpspriser", href: "/inkopspriser" }],
    };
  },
});

// ---------------------------------------------------------------------------
// takt_i_automat
// ---------------------------------------------------------------------------

const paceInput = z
  .object({
    automat: scopeSchema.automat,
    dagar: z
      .number()
      .int()
      .min(3)
      .max(365)
      .optional()
      .describe("Bara de senaste N dagarna (t.ex. 14). Utelämna för 'sedan titeln kom in'."),
    antal: z
      .number()
      .int()
      .min(1)
      .max(60)
      .optional()
      .describe("Högst så många rader. Standard 30."),
  })
  .strict();

export const paceTool = defineTool({
  name: "takt_i_automat",
  title: "Takt i automaten",
  label: (input) => (input.automat ? `Takt i ${input.automat}` : "Takt i automaterna"),
  description:
    "Per automat × titel SOM LIGGER I AUTOMATEN NU: dagar i automaten (sedan titeln kom in, minus dagar den var slutsåld), sålda pack, pack per vecka, intäkt per vecka, marginal, antal i automaten och i vårt lager. Långsammast först (per vecka, inte total). Plus ej_i_automat: titlar i vårt lager som inte ligger i någon automat, med takten de haft. Använd för 'vad har sålt sämst i automat X sedan start (måste vara i maskinen nu)', 'vilka packs skulle du byta ut, ta 14 dagar', 'vad ska vi lägga in i stället'.",
  roles: ECONOMY_ROLES,
  available: notDemo,
  input: paceInput,
  async run(ctx: ToolContext, input) {
    const master = await ctx.master();
    const machine = input.automat ? resolveOne(master.machines, input.automat, "automat") : null;
    const org = ctx.viewer.organization.id;
    const today = ctx.today;
    const raw = await withUserDbFor(ctx.viewer.user, async (tx) => {
      const slots = Array.from(
        await tx.execute(sql`
          with slot as (
            select ms.machine_id, ms.title_id, min(ms.valid_from) as valid_from
            from public.machine_slots ms
            where ms.organization_id = ${org}::uuid and ms.valid_from <= ${today}::date
              and (ms.valid_to is null or ms.valid_to >= ${today}::date)
            group by 1, 2
          ), content as (
            select coalesce(s.machine_id, c.machine_id) as machine_id,
                   coalesce(s.title_id, c.title_id) as title_id, s.valid_from
            from slot s
            full join (select machine_id, title_id from public.machine_slot_capacity
                       where organization_id = ${org}::uuid) c
              on c.machine_id = s.machine_id and c.title_id = s.title_id
          )
          select x.machine_id::text, x.title_id::text, x.valid_from::text as valid_from,
                 loc.id::text as location_id,
                 coalesce(sl.quantity, 0)::int as on_hand,
                 (select min(e.business_date) from public.stock_events e
                   where e.organization_id = ${org}::uuid and e.location_id = loc.id
                     and e.title_id = x.title_id and e.kind = 'refill'
                     and (x.valid_from is null or e.business_date >= x.valid_from))::text as first_refill,
                 (select min(e.business_date) from public.stock_events e
                   where e.organization_id = ${org}::uuid and e.location_id = loc.id
                     and e.title_id = x.title_id)::text as first_event
          from content x
          left join public.stock_locations loc
            on loc.organization_id = ${org}::uuid and loc.machine_id = x.machine_id and loc.kind = 'machine'
          left join public.stock_levels sl
            on sl.organization_id = ${org}::uuid and sl.location_id = loc.id and sl.title_id = x.title_id`),
      ) as Array<Record<string, string | number | null>>;
      const events = Array.from(
        await tx.execute(sql`
          select loc.machine_id::text as machine_id, e.title_id::text, e.business_date::text as d,
                 e.kind::text as kind, e.quantity::int as q, e.seq::bigint as seq
          from public.stock_events e
          join public.stock_locations loc on loc.organization_id = e.organization_id and loc.id = e.location_id
          where e.organization_id = ${org}::uuid and loc.kind = 'machine'
            and e.business_date <= ${today}::date`),
      ) as Array<Record<string, string | number | null>>;
      const warehouse = Array.from(
        await tx.execute(sql`
          select sl.title_id::text, sum(sl.quantity)::int as q
          from public.stock_levels sl
          join public.stock_locations loc on loc.organization_id = sl.organization_id and loc.id = sl.location_id
          where sl.organization_id = ${org}::uuid and loc.kind = 'warehouse' and loc.archived_at is null
          group by 1`),
      ) as Array<Record<string, string | number | null>>;
      return { slots, events, warehouse };
    });
    const activeMachines = new Set(
      master.machines.filter((m) => !m.archived && !m.isExample).map((m) => m.id),
    );
    const slots = raw.slots
      .filter((s) => activeMachines.has(String(s.machine_id)))
      .filter((s) => !machine || s.machine_id === machine.id)
      .map((s) => ({
        machineId: String(s.machine_id),
        titleId: String(s.title_id),
        since: String(s.first_refill ?? s.valid_from ?? s.first_event ?? today),
        onHand: Number(s.on_hand ?? 0),
      }));
    const earliest = slots.reduce((d, s) => (s.since < d ? s.since : d), today);
    const historyStart = addDays(today, -59);
    const orders = await loadIntradayOrders(ctx, {
      from: earliest < historyStart ? earliest : historyStart,
      to: today,
    });
    const canonical = canonicalTitle(master);
    const rows = machinePace({
      slots,
      orders: orders.map((o) => ({ ...o, titleId: canonical(o.titleId) })),
      events: raw.events.map((e) => ({
        machineId: String(e.machine_id),
        titleId: String(e.title_id),
        businessDate: String(e.d),
        kind: String(e.kind),
        quantity: Number(e.q),
        order: Number(e.seq),
      })),
      today,
      ...(input.dagar ? { windowDays: input.dagar } : {}),
    });
    // Marginal per titel (senaste 30 dagarna, som Inköpspriser).
    const period: Period = { start: addDays(today, -29), end: today };
    const domain = await loadDomainInputFor(ctx.viewer, { period, compare: null }, ctx.now);
    const margin = new Map(
      currentPriceEconomics({ ...domain.current }).map((e) => [e.titleId, e.marginBp]),
    );
    const warehouse = new Map(raw.warehouse.map((w) => [String(w.title_id), Number(w.q)]));
    const titleName = (id: string) => master.titles.find((t) => t.id === id)?.name ?? id;
    const machineName = (id: string) => {
      const m = master.machines.find((x) => x.id === id);
      return m ? `${m.name} (${m.code})` : id;
    };
    const inMachine = new Set(rows.map((r) => r.titleId));
    // Titlar i vårt lager som inte ligger i någon automat, med takten de haft (60 dagar).
    const soldBy = new Map<string, { units: number; last: IsoDate }>();
    for (const o of orders) {
      const id = canonical(o.titleId);
      if (!id || o.businessDate < historyStart) continue;
      const cur = soldBy.get(id) ?? { units: 0, last: o.businessDate };
      soldBy.set(id, {
        units: cur.units + 1,
        last: o.businessDate > cur.last ? o.businessDate : cur.last,
      });
    }
    const notInMachine = [...warehouse.entries()]
      .filter(([id, q]) => q > 0 && !inMachine.has(id))
      .map(([id, q]) => ({
        titel: titleName(id),
        iVartLager: q,
        saldaSenaste60Dagar: soldBy.get(id)?.units ?? 0,
        senastSald: soldBy.get(id)?.last ?? null,
        marginal: pct(margin.get(id) ?? null),
      }))
      .sort((a, b) => b.saldaSenaste60Dagar - a.saldaSenaste60Dagar);
    const shown = rows.slice(0, input.antal ?? 30);
    const perWeek = (t: number) => (t / 10).toFixed(1).replace(".", ",");
    const first = shown[0];
    return {
      summary: first
        ? `${count(rows.length)} titlar i automaterna; långsammast ${titleName(first.titleId)} i ${machineName(first.machineId)}: ${perWeek(first.perWeekTenths)} pack per vecka (${count(first.units)} på ${count(first.days)} dagar).`
        : "Inga titlar ligger i automaterna enligt facken.",
      data: {
        matt: "pack per vecka i automaten (sålda × 7 ÷ dagar i automaten utan slutsålda dagar)",
        fonster: input.dagar ? `senaste ${input.dagar} dagarna` : "sedan titeln kom in",
        rader: shown.map((r) => ({
          automat: machineName(r.machineId),
          titel: titleName(r.titleId),
          iAutomatenSedan: r.from,
          dagar: r.days,
          slutsaldaDagar: r.soldOutDays,
          salda: r.units,
          packPerVecka: perWeek(r.perWeekTenths),
          intaktPerVecka: kr(r.revenuePerWeekOre),
          marginal: pct(margin.get(r.titleId) ?? null),
          iAutomaten: r.onHand,
          iVartLager: warehouse.get(r.titleId) ?? 0,
        })),
        ej_i_automat: notInMachine.slice(0, 15),
      },
      figures: shown.slice(0, 4).map((r) => ({
        label: `${titleName(r.titleId)} (${master.machines.find((m) => m.id === r.machineId)?.code ?? ""})`,
        value: `${perWeek(r.perWeekTenths)} pack/vecka`,
      })),
      links: machine
        ? [
            {
              label: machine.name,
              href: `/automater/${encodeURIComponent(machine.code.toLowerCase())}`,
            },
          ]
        : [{ label: "Automater", href: "/automater" }],
    };
  },
});

// ---------------------------------------------------------------------------
// rakna
// ---------------------------------------------------------------------------

const calcInput = z
  .object({
    uttryck: z
      .array(
        z
          .object({
            etikett: z
              .string()
              .min(1)
              .max(80)
              .describe("Vad talet är, t.ex. 'Skillnad mot förra lördagen'."),
            uttryck: z
              .string()
              .min(1)
              .max(300)
              .describe(
                "Uttrycket: tal, + − * / ( ) och %, t.ex. '(4 280 − 3 610) / 3 610 * 100'.",
              ),
          })
          .strict(),
      )
      .min(1)
      .max(20),
  })
  .strict();

export const calculatorTool = defineTool({
  name: "rakna",
  title: "Räknare",
  label: () => "Räknar",
  description:
    "Räknar ut härledda tal exakt (summor, skillnader, procent, snitt) så att du aldrig räknar i huvudet. Tal med mellanslag som tusentalsavgränsare och komma som decimaltecken går bra. % efter ett tal betyder hundradelar. Svaret avrundas till 2 decimaler. Använd för varje tal i svaret som inte står direkt i ett verktygsresultat.",
  roles: ALL_ROLES,
  input: calcInput,
  async run(_ctx: ToolContext, input) {
    const results = input.uttryck.map((u) => {
      const value = evaluateExpression(u.uttryck);
      const rounded = Math.round(value * 100) / 100;
      return {
        etikett: u.etikett,
        uttryck: u.uttryck,
        resultat: rounded,
        avrundat: Math.round(value),
      };
    });
    return {
      summary: results.map((r) => `${r.etikett}: ${r.resultat}`).join("; "),
      data: { resultat: results },
      figures: results
        .slice(0, 6)
        .map((r) => ({ label: r.etikett, value: String(r.resultat).replace(".", ",") })),
      links: [],
    };
  },
});
