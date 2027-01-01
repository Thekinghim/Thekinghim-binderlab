import type { Metadata } from "next";
import Link from "next/link";

import { ButtonLink } from "@/components/v2/button";
import { Card } from "@/components/v2/card";
import { V2Page, headerDate } from "@/components/v2/shell/page";
import { addDays } from "@/domain";
import { requireRoute, requireViewer } from "@/server/data/core";
import { businessToday } from "@/server/data/core/loaders";
import {
  loadDocumentPartiesFor,
  loadPartnerPeriodFor,
  MAX_DAYS,
  type PartnerPeriod,
} from "@/server/payouts/partner-period";

import { dayMonth, kr, krExact, plural } from "../../_components/fmt";
import { parseKr } from "../_lib/model";
import { CopyText } from "./copy-text";
import { PdfCard } from "./pdf-card";
import { PeriodForm } from "./period-form";
import {
  diffText,
  partnerRows,
  periodText,
  profitRows,
  signed,
  spanText,
  paidTexts,
  uncertainTexts,
  validDay,
  type PeriodRow,
} from "./text";
import "../_components/utbetalningar.css";

export const metadata: Metadata = { title: "Hitta period" };

type SearchParams = Record<string, string | string[] | undefined>;

const one = (v: string | string[] | undefined) => (typeof v === "string" ? v.trim() : "");

/**
 * Pengar → Utbetalningar → Hitta period: från en startdag och ett belopp, dagarna där
 * partnerns del ligger närmast beloppet, med en sammanställning att skicka. Läser bara:
 * inget sparas eller markeras som betalt. Ägare och admin.
 */
export default async function PeriodPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const [ctx, sp] = await Promise.all([requireRoute("utbetalningar"), searchParams]);
  const viewer = await requireViewer();
  const now = new Date(ctx.now);
  const yesterday = addDays(businessToday(now, ctx.timeZone), -1);
  const from = one(sp.fran);
  const amount = one(sp.belopp);
  const asked = from !== "" || amount !== "";
  const targetOre = parseKr(amount);
  const error = !asked
    ? null
    : !validDay(from)
      ? "Välj en startdag."
      : from > yesterday
        ? "Startdagen måste vara i går eller tidigare. Bara hela dagar räknas."
        : targetOre === null || targetOre <= 0
          ? "Skriv ett belopp över 0 kr."
          : null;
  const result =
    asked && error === null
      ? await loadPartnerPeriodFor(viewer, { start: from, targetOre: targetOre! }, now)
      : null;

  // Adressen kan fylla i bolagen första gången (sparas när PDF:en laddas ner).
  const saved = result?.ok ? await loadDocumentPartiesFor(viewer) : null;
  const parties = saved && {
    ...saved,
    from: saved.saved ? saved.from : one(sp.avsandare).slice(0, 300) || saved.from,
    to: saved.saved ? saved.to : one(sp.mottagare).slice(0, 300) || saved.to,
  };

  return (
    <V2Page
      title="Hitta period"
      date={headerDate(now, ctx.timeZone)}
      tools={
        <ButtonLink href="/pengar/utbetalningar" size="sm">
          Alla utbetalningar
        </ButtonLink>
      }
    >
      <div className="ut" data-testid="hitta-period">
        <Card title="Startdag och belopp" className="ut-full">
          <PeriodForm
            from={validDay(from) ? from : ""}
            amount={amount}
            max={yesterday}
            error={error}
          />
        </Card>
        {result && !result.ok ? (
          <Card className="ut-full">
            <div className="ut-empty">
              {result.reason === "no_agreement"
                ? "Avtalet med partnern gällde inte den startdagen. Välj en senare dag."
                : "Det finns inga hela dagar att räkna på än."}
            </div>
          </Card>
        ) : null}
        {result?.ok ? <Result p={result.period} targetOre={targetOre!} parties={parties!} /> : null}
      </div>
    </V2Page>
  );
}

function Result({
  p,
  targetOre,
  parties,
}: {
  p: PartnerPeriod;
  targetOre: number;
  parties: { from: string; to: string; saved: boolean };
}) {
  const paid = paidTexts(p);
  const uncertain = uncertainTexts(p);
  return (
    <>
      <Card className="ut-full">
        <div className="ut-hero">
          <div>
            <div className="lbl" data-testid="period-span">
              Till {p.partnerName} · {spanText(p.start, p.end)}
            </div>
            <div className="big" data-testid="period-amount">
              {krExact(p.amountOre)}
            </div>
            <div className="lbl">
              {p.short
                ? `Dagarna räcker inte till ${kr(targetOre)}. Det här är allt till och med ${dayMonth(p.end)} (högst ${MAX_DAYS} dagar).`
                : `Närmast ${kr(targetOre)}: ${diffText(p.amountOre, targetOre)}`}
            </div>
          </div>
          <div className="acts">
            <CopyText text={periodText(p)} />
          </div>
        </div>
      </Card>

      {paid.length + uncertain.length > 0 ? (
        <Card title="Kolla innan du betalar" className="ut-full">
          <div className="ut-rows" data-testid="period-notes">
            {[...paid, ...uncertain].map((t) => (
              <div key={t} className="ut-row">
                <div>{t}</div>
              </div>
            ))}
            {p.unpricedOrders > 0 ? (
              <div className="ut-row">
                <Link href="/inkopspriser" className="ut-link">
                  Lägg in priset
                </Link>
              </div>
            ) : null}
          </div>
        </Card>
      ) : null}

      <PdfCard key={`${p.start}-${p.end}`} start={p.start} end={p.end} parties={parties} />

      <Card title={`Det ${p.partnerName} får`}>
        <Rows rows={partnerRows(p)} sum={{ label: "Summa", ore: p.amountOre }} />
      </Card>
      <Card title="Om perioden slutar en annan dag">
        <div className="ut-rows">
          {p.around.map((a) => (
            <div key={a.end} className="ut-row">
              <div>
                <div className="nm">
                  Till och med {dayMonth(a.end)}
                  {a.end === p.end ? " (närmast)" : ""}
                </div>
                <div className="sm">{diffText(a.amountOre, targetOre)}</div>
              </div>
              <div className="am">{kr(a.amountOre)}</div>
            </div>
          ))}
        </div>
      </Card>
      <Card title="Så räknades vinsten">
        <Rows rows={profitRows(p)} sum={{ label: "Vinst att dela", ore: p.profitOre }} />
      </Card>
      <Card title="Per automat">
        <div className="ut-rows">
          {p.machines.map((m) => (
            <div key={m.name} className="ut-row">
              <div>
                <div className="nm">{m.name}</div>
                <div className="sm">{plural(m.count, "såld", "sålda")}</div>
              </div>
              <div className="am">{kr(m.soldOre)}</div>
            </div>
          ))}
        </div>
      </Card>
      <Card title="Sålda varor och inköpspris" className="ut-full">
        <div className="ut-rows">
          {p.titles.map((t, i) => (
            <div key={`${t.name}-${i}`} className="ut-row">
              <div>
                <div className="nm">{t.name}</div>
                <div className="sm">
                  {plural(t.count, "såld", "sålda")} för {kr(t.soldOre)}
                </div>
              </div>
              <div className="am">{t.costOre === null ? "Pris saknas" : kr(t.costOre)}</div>
            </div>
          ))}
        </div>
      </Card>
      <p className="ut-summary ut-full">
        Inget är sparat eller markerat som betalt. Beloppet är det {p.partnerName} ska ha för
        dagarna, inte pengar som säkert har kommit in på kontot än. Gamla skulder och rättelser är
        inte med.
      </p>
    </>
  );
}

function Rows({ rows, sum }: { rows: readonly PeriodRow[]; sum: PeriodRow }) {
  return (
    <div className="ut-rows">
      {[...rows, sum].map((r, i) => (
        <div key={r.label} className="ut-row">
          <div>
            <div className="nm">{i === rows.length ? <b>{r.label}</b> : r.label}</div>
            {r.sub ? <div className="sm">{r.sub}</div> : null}
          </div>
          <div className="am">{signed(r.ore)}</div>
        </div>
      ))}
    </div>
  );
}
