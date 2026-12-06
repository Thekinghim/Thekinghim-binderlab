/**
 * Den samlade butiksrapporten som A4: ett blad till butiksägarens bolag med sammanställningen
 * per butik och ETT fakturablock för alla butiker, sedan varje butiks vanliga rapport för
 * samma period (StoreReportDocument utan eget fakturablock). Bygger bara på ögonblicksbilden
 * (`GroupSnapshot`); alla belopp kommer ur @/reports (store-group och butiksrapporten).
 *
 * Samma regler som butiksrapporten: inga inköp, marginaler eller interna mål utanför
 * butikernas egna uträkningar.
 */

import {
  ReportFact,
  ReportKpiRow,
  ReportNote,
  ReportSection,
  ReportTable,
  ReportTitle,
  type ReportColumn,
} from "@/components/report/report-blocks";
import { ReportDocument, ReportPage, type ReportLayout } from "@/components/report/report-document";
import { formatInt } from "@/lib/format";
import type { GroupStoreRow } from "@/reports";
import { ownerLine } from "@/reports";
import type { GroupSnapshot } from "@/server/reports/snapshot";

import {
  SECTION_TAG,
  TITLE_TAG,
  datePeriod,
  kronor,
  periodLabel,
  sek,
  sekValue,
  type HeadingLevel,
} from "./shared";
import { StoreReportDocument } from "./store-report";

function storeColumns(
  totals: GroupSnapshot["report"]["totals"],
  exVat: boolean,
): ReportColumn<GroupStoreRow>[] {
  return [
    { key: "name", header: "Butik", width: "34%", render: (s) => s.name, total: "Totalt" },
    {
      key: "orders",
      header: "Sålda pack",
      numeric: true,
      render: (s) => formatInt(s.orders),
      total: formatInt(totals.orders),
    },
    {
      key: "revenue",
      header: "Försäljning",
      numeric: true,
      render: (s) => sek(s.revenueOre),
      total: sek(totals.revenueOre),
    },
    {
      key: "compensation",
      header: exVat ? "Ersättning exkl. moms" : "Ersättning",
      numeric: true,
      render: (s) => kronor(s.compensationOre),
      total: kronor(totals.compensationOre),
    },
  ];
}

export function StoreGroupReportDocument({
  snapshot,
  layout = "stack",
  level = "page",
  recipient,
}: {
  snapshot: GroupSnapshot;
  layout?: ReportLayout;
  level?: HeadingLevel;
  /** Mottagarens namn i sidhuvudet. Standard: bolaget. */
  recipient?: string;
}) {
  const r = snapshot.report;
  const company = r.company;
  const month = periodLabel(snapshot);
  const machines = snapshot.stores.reduce((n, x) => n + x.report.machines.length, 0);
  const payer = r.payer;
  const who = recipient ?? company.name;

  const doc = {
    title: `Samlad butiksrapport ${month}`,
    recipient: who,
    sender: payer?.name ?? snapshot.organization.name,
    period: datePeriod(snapshot.period),
    generatedAt: new Date(snapshot.generatedAt),
    timeZone: snapshot.organization.timeZone,
    layout,
  };

  const owner =
    payer && snapshot.stores[0]?.report.basis
      ? ownerLine(snapshot.stores[0].report.basis, machines)
      : null;

  return (
    <>
      <ReportDocument {...doc}>
        <ReportPage className="gap-[5mm]">
          <ReportTitle
            as={TITLE_TAG[level]}
            eyebrow={`Samlad butiksrapport · ${company.name}`}
            title={r.conclusion.text}
          >
            {snapshot.greeting ? <p className="whitespace-pre-line">{snapshot.greeting}</p> : null}
          </ReportTitle>

          <ReportKpiRow
            items={[
              { label: "Försäljning", value: sekValue(r.totals.revenueOre), unit: "kr" },
              { label: "Sålda pack", value: formatInt(r.totals.orders) },
              {
                label: r.exVat ? "Er ersättning exkl. moms" : "Er ersättning",
                value: sekValue(r.totals.compensationOre),
                unit: "kr",
                context: r.stores.length === 1 ? "1 butik" : `${r.stores.length} butiker`,
              },
            ]}
          />

          <ReportSection
            as={SECTION_TAG[level]}
            index={1}
            eyebrow="Butikerna"
            title={`${r.stores.length === 1 ? "1 butik" : `${r.stores.length} butiker`} i rapporten.`}
            aside="Uträkningen per butik står på butikens egna sidor."
          >
            <ReportTable
              caption="Försäljning och ersättning per butik under perioden."
              columns={storeColumns(r.totals, r.exVat)}
              rows={r.stores}
              rowKey={(s) => s.storeId}
            />
          </ReportSection>

          <section
            aria-label="Underlag för bokföringen"
            className="grid grid-cols-[4fr_3fr_5fr] items-start gap-[6mm] border-t border-line-strong pt-[2.5mm]"
          >
            <ReportFact label="Ersättningen betalas av">
              {payer ? (
                <>
                  <p className="font-medium">
                    {payer.name}
                    {payer.brand ? (
                      <span className="font-normal text-muted">
                        {" "}
                        (verksamheten kallas {payer.brand})
                      </span>
                    ) : null}
                  </p>
                  {owner ? <p className="text-muted">{owner}</p> : null}
                  {payer.orgNumber ? (
                    <p className="tnum text-muted">Org.nr {payer.orgNumber}</p>
                  ) : null}
                  {payer.vatNumber ? (
                    <p className="tnum text-muted">Momsreg.nr {payer.vatNumber}</p>
                  ) : null}
                  {payer.address ? <p className="tnum text-muted">{payer.address}</p> : null}
                </>
              ) : (
                <p className="font-medium">{snapshot.organization.name}</p>
              )}
            </ReportFact>
            <ReportFact label="Mottagare">
              <p className="font-medium">{company.name}</p>
              <p className="tnum text-muted">Org.nr {company.orgNumber}</p>
              {company.vatNumber ? (
                <p className="tnum text-muted">Momsreg.nr {company.vatNumber}</p>
              ) : null}
              {company.address ? <p className="tnum text-muted">{company.address}</p> : null}
              {company.contactName ? <p className="text-muted">{company.contactName}</p> : null}
              {(company.invoiceEmail ?? company.email) ? (
                <p className="text-muted">{company.invoiceEmail ?? company.email}</p>
              ) : null}
            </ReportFact>
            <ReportFact label={r.invoice.title}>
              {r.invoice.empty ? (
                <p className="text-muted">{r.invoice.empty}</p>
              ) : (
                <dl className="flex flex-col">
                  {r.invoice.rows.map((row) => (
                    <div
                      key={row.key}
                      className={
                        row.strong
                          ? "flex items-baseline justify-between gap-[3mm] border-t border-line font-medium"
                          : "flex items-baseline justify-between gap-[3mm] text-muted"
                      }
                    >
                      <dt>{row.label}</dt>
                      <dd className="tnum font-mono text-[10.5px] whitespace-nowrap">
                        {kronor(row.amountOre)}
                      </dd>
                    </div>
                  ))}
                </dl>
              )}
            </ReportFact>
          </section>

          {r.invoice.notes.length > 0 ? (
            <p className="text-[10px] leading-[13.5px] text-muted">{r.invoice.notes.join(" ")}</p>
          ) : null}

          <ReportNote>
            En faktura för alla butikerna. Försäljningen och ersättningen per butik räknas som i
            butikens egen rapport; varje butik står på sina egna sidor efter den här.
            Beräkningsversion {snapshot.calcVersion}.
          </ReportNote>
        </ReportPage>
      </ReportDocument>
      {snapshot.stores.map((store) => (
        <StoreReportDocument
          key={store.store.id}
          snapshot={store}
          layout={layout}
          level={level === "page" ? "embedded" : level}
          recipient={who}
          invoice={false}
        />
      ))}
    </>
  );
}
