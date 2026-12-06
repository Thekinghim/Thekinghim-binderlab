"use client";

import Link from "next/link";
import { useState, type ReactNode } from "react";

import { wallClockIn } from "@/components/shell/period-state";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import { StateMessage } from "@/components/ui/state-message";
import { StatusTag } from "@/components/ui/status-tag";
import { formatAmountOre } from "@/components/v2/format";
import { formatDateTime, formatInt, MISSING } from "@/lib/format";

import {
  CANCEL_LABEL,
  CONFIRM_LABEL,
  CONFIRM_TEXT,
  MARK_LABEL,
  pressTestPurchase,
  TEST_PURCHASE_LABEL,
  testPurchaseNote,
  UNDO_LABEL,
  type TestPurchaseStep,
  STOCK_GAP_LABEL,
  STOCK_GAP_REPLACED_TAG,
  NAYAX_LABEL,
} from "../_lib/test-purchase";
import type { OrderDetail } from "../_lib/types";

const PROVIDER: Record<string, string> = {
  awish_csv: "Awish, CSV-fil",
  awish_grpc: "Awish, API",
  awish_web: "Awish, webbhämtning",
  awish_extension: "Awish, Chrome-tillägg",
  manual_csv: "Annan automat, CSV-fil",
  awish_stock_gap: "Awish saldo, köpet saknas i Awish",
  nayax: "Nayax, kortläsaren (köpet saknas i Awish)",
  vndy: "Vndy, API",
};

/** Ord i providerns namn; står alla redan i datakällans namn upprepas providern inte. */
const PROVIDER_WORDS: Record<string, readonly string[]> = {
  awish_csv: ["awish", "csv"],
  awish_grpc: ["awish", "api"],
  awish_web: ["awish", "webb"],
  awish_extension: ["awish", "tillägg"],
  manual_csv: ["csv"],
  awish_stock_gap: ["saldot"],
  nayax: ["nayax"],
  vndy: ["vndy"],
};

/** Providern att visa efter datakällans namn, eller null när namnet redan säger den. */
export function providerNote(name: string, provider: string): string | null {
  const label = PROVIDER[provider] ?? provider;
  const words = PROVIDER_WORDS[provider];
  const lower = name.toLocaleLowerCase("sv-SE");
  if (words?.every((w) => lower.includes(w))) return null;
  if (lower === label.toLocaleLowerCase("sv-SE")) return null;
  return label;
}

const TRIGGER: Record<string, string> = {
  upload: "Uppladdad fil",
  schedule: "Schemalagd hämtning",
  webhook: "Webhook",
};

const PAYMENT: Record<string, string> = {
  card: "Kort",
  swish: "Swish",
  cash: "Kontant",
};

/** "1 nov. 2026 17:17" i organisationens tidszon. */
function at(iso: string, timeZone: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return MISSING;
  return formatDateTime(wallClockIn(d, timeZone), { year: "always" });
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-1 gap-0.5 border-t border-v2-line2 py-2 first:border-t-0 sm:grid-cols-[9rem_1fr] sm:gap-4">
      <dt className="text-v2-sm text-v2-mute">{label}</dt>
      <dd className="min-w-0 text-v2-md break-words text-v2-ink">{children}</dd>
    </div>
  );
}

/** Underavsnitt i dialogen: etikett och en linje, tätare än PanelSection. */
function Group({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-1 border-t border-v2-line pt-4 not-first:mt-5 first:border-t-0 first:pt-0">
      <h3 className="text-v2-md font-[650] text-v2-ink">{label}</h3>
      <dl className="flex flex-col">{children}</dl>
    </section>
  );
}

function Muted({ children }: { children: ReactNode }) {
  return <span className="text-muted">{children}</span>;
}

/** Källans namn på automaten, och dess id om det skiljer sig från namnet. */
function SourceMachine({
  externalId,
  externalName,
  deviceNo,
}: {
  externalId: string;
  externalName: string | null;
  deviceNo: string | null;
}) {
  const name = externalName ?? externalId;
  const ids = [deviceNo, externalId].filter(
    (v, i, all): v is string => v !== null && v !== name && all.indexOf(v) === i,
  );
  return (
    <>
      {name}
      {ids.length ? (
        <Muted>
          {" · "}
          <span className="text-v2-sm">{ids.join(" · ")}</span>
        </Muted>
      ) : null}
    </>
  );
}

/** Laddar: samma rader som innehållet, utan värden. */
export function OrderDetailSkeleton() {
  return (
    <div aria-busy="true" aria-label="Laddar ordern" className="flex flex-col gap-3">
      {[60, 40, 72, 52, 66, 48].map((w, i) => (
        <div key={i} className="flex items-center gap-4 py-1.5">
          <Skeleton className="h-2.5 w-24" />
          <span className="block h-3" style={{ width: `${w}%` }}>
            <Skeleton className="h-3 w-full" />
          </span>
        </div>
      ))}
    </div>
  );
}

export function OrderDetailError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <StateMessage
      kind="loading-failed"
      compact
      message={message}
      action={{ label: "Försök igen", onClick: onRetry }}
    />
  );
}

export function OrderNotFound() {
  return (
    <StateMessage
      kind="empty"
      compact
      code="0 träffar"
      message="Ordern finns inte i den här organisationen."
    />
  );
}

/**
 * Raden överst för en order från saldot (Awish saknar ordern), eller en ersatt sådan, och för
 * en riktig order som ersatte en preliminär i en stängd månad.
 */
function StockGapStatus({ detail, timeZone }: { detail: OrderDetail; timeZone: string }) {
  if (detail.stockGap) {
    const replaced = detail.stockGap.replacedBy;
    return (
      <div className="mb-6 flex flex-col gap-2" data-stock-gap>
        <p className="flex flex-wrap items-center gap-2 text-v2-md text-fg">
          <StatusTag status="neutral">
            {replaced ? STOCK_GAP_REPLACED_TAG : STOCK_GAP_LABEL}
          </StatusTag>
          <span>{replaced ? "Räknas inte i försäljningen." : "Räknas i försäljningen."}</span>
        </p>
        <p className="text-sm text-muted">
          {replaced
            ? `Awish registrerade köpet senare (order ${replaced}). Den ordern räknas i stället.`
            : `Ett pack försvann ur automaten mellan ${at(detail.stockGap.from, timeZone)} och ${at(detail.orderedAt, timeZone)} enligt Awish saldo, men Awish har ingen order för det. Kommer Awishs order senare ersätter den här ordern.`}
        </p>
      </div>
    );
  }
  if (detail.nayax) {
    const replaced = detail.nayax.replacedBy;
    return (
      <div className="mb-6 flex flex-col gap-2" data-nayax>
        <p className="flex flex-wrap items-center gap-2 text-v2-md text-fg">
          <StatusTag status="neutral">{replaced ? STOCK_GAP_REPLACED_TAG : NAYAX_LABEL}</StatusTag>
          <span>{replaced ? "Räknas inte i försäljningen." : "Räknas i försäljningen."}</span>
        </p>
        <p className="text-sm text-muted">
          {replaced
            ? `Awish registrerade köpet senare (order ${replaced}). Den ordern räknas i stället.`
            : "Kortläsaren (Nayax) drog pengarna, men Awish har ingen order för köpet. Kommer Awishs order senare ersätter den här ordern."}
        </p>
      </div>
    );
  }
  if (detail.replacesClosedGap) {
    return (
      <div className="mb-6 flex flex-col gap-2" data-stock-gap>
        <p className="flex flex-wrap items-center gap-2 text-v2-md text-fg">
          <StatusTag status="neutral">Räknad från saldot</StatusTag>
          <span>Räknas inte i försäljningen.</span>
        </p>
        <p className="text-sm text-muted">
          Köpet räknades redan (från saldot eller Nayax) i en stängd månad, så den här ordern räknas
          inte en gång till.
        </p>
      </div>
    );
  }
  return null;
}

/** Testköpets rad överst i detaljvyn (bara när ordern är ett testköp). */
function TestPurchaseStatus({ detail, timeZone }: { detail: OrderDetail; timeZone: string }) {
  if (
    !detail.testPurchase ||
    detail.stockGap?.replacedBy ||
    detail.nayax?.replacedBy ||
    detail.replacesClosedGap
  ) {
    return null;
  }
  const note = testPurchaseNote(detail.testPurchase, (iso) => at(iso, timeZone));
  return (
    <div className="mb-6 flex flex-col gap-2">
      <p className="flex flex-wrap items-center gap-2 text-v2-md text-fg">
        <StatusTag status="neutral">{TEST_PURCHASE_LABEL}</StatusTag>
        <span>Räknas inte i försäljningen.</span>
      </p>
      {note ? <p className="text-sm text-muted">{note}</p> : null}
    </div>
  );
}

/** Visas i stället för testköpsknappen när orderns månad är stängd. */
export const MONTH_CLOSED_TEXT =
  "Månaden är stängd. Testköp ändras inte där. Ägaren kan öppna månaden igen under Butiker → Utbetalning.";

/**
 * Knappen för ägare och admin, längst ner i dialogen och i lugn stil: att markera en order
 * som testköp tar bort den ur all försäljning, så den kräver en bekräftelse. Ångra gör
 * det direkt.
 */
function TestPurchaseButton({
  detail,
  testPurchase,
}: {
  detail: OrderDetail;
  testPurchase: TestPurchaseControl;
}) {
  const [step, setStep] = useState<TestPurchaseStep>("idle");
  const press = () => {
    const next = pressTestPurchase(step, detail.testPurchase !== null);
    setStep(next.step);
    if (next.commit) testPurchase.onChange(!detail.testPurchase);
  };
  return (
    <section className="mt-6 flex flex-col gap-3 border-t border-line pt-4">
      {step === "confirm" ? (
        <p role="alert" className="text-v2-md text-fg">
          {CONFIRM_TEXT}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="button"
          size="sm"
          variant={step === "confirm" ? "primary" : "ghost"}
          loading={testPurchase.saving}
          disabled={testPurchase.saving}
          onClick={press}
        >
          {detail.testPurchase ? UNDO_LABEL : step === "confirm" ? CONFIRM_LABEL : MARK_LABEL}
        </Button>
        {step === "confirm" ? (
          <Button type="button" size="sm" variant="ghost" onClick={() => setStep("idle")}>
            {CANCEL_LABEL}
          </Button>
        ) : null}
        {testPurchase.error ? (
          <span role="alert" className="text-sm text-fg">
            {testPurchase.error}
          </span>
        ) : null}
      </div>
    </section>
  );
}

/** Knappen "Markera som testköp" / "Ångra testköp" (bara ägare och admin). */
export interface TestPurchaseControl {
  readonly saving: boolean;
  readonly error: string | null;
  readonly onChange: (test: boolean) => void;
}

/** Orderns uppgifter: order, titel, automat och butik, källa och import. */
export function OrderDetailView({
  detail,
  timeZone,
  canOpenImport,
  testPurchase = null,
}: {
  detail: OrderDetail;
  timeZone: string;
  canOpenImport: boolean;
  /** null = får inte ändra (läsaren). */
  testPurchase?: TestPurchaseControl | null;
}) {
  const sameTitle =
    detail.title !== null &&
    detail.title.name.trim().toLowerCase() === detail.rawTitle.trim().toLowerCase();
  const imp = detail.import;
  const provider = providerNote(detail.dataSource.name, detail.dataSource.provider);

  return (
    <div className="flex flex-col">
      <StockGapStatus detail={detail} timeZone={timeZone} />
      <TestPurchaseStatus detail={detail} timeZone={timeZone} />
      <Group label="Order">
        <Row label="Ordernummer">
          <span className="tnum">{detail.externalId}</span>
        </Row>
        <Row label="Tid">
          <span className="tnum">{at(detail.orderedAt, timeZone)}</span>
        </Row>
        <Row label="Belopp">
          <span className="tnum">{formatAmountOre(detail.amountOre)}</span>
        </Row>
        <Row label="Betalsätt">
          {detail.paymentMethod ? (
            (PAYMENT[detail.paymentMethod.toLowerCase()] ?? detail.paymentMethod)
          ) : (
            <Muted>Anges inte av källan</Muted>
          )}
        </Row>
      </Group>

      <Group label="Titel">
        <Row label="Tolkad titel">
          {detail.title ? (
            <>
              {detail.title.name}
              {detail.title.series ? <Muted> · {detail.title.series}</Muted> : null}
            </>
          ) : (
            <Muted>Ingen titel kopplad</Muted>
          )}
        </Row>
        <Row label="Originaltitel">
          <span className="text-v2-sm">{detail.rawTitle}</span>
          {sameTitle ? null : detail.title ? (
            <span className="block pt-1 text-xs text-subtle">Originaltitel i Awish.</span>
          ) : null}
        </Row>
      </Group>

      <Group label="Automat och butik">
        <Row label="Automat">
          {detail.machine ? (
            <>
              <span className="tnum">{detail.machine.code}</span>
              {detail.machine.name !== detail.machine.code ? (
                <Muted> · {detail.machine.name}</Muted>
              ) : null}
            </>
          ) : (
            <Muted>Inte kopplad till någon automat</Muted>
          )}
        </Row>
        <Row label="Butik">
          {detail.store ? detail.store.name : <Muted>Ingen placering den dagen</Muted>}
        </Row>
        <Row label="I källan">
          {detail.sourceMachine ? (
            <SourceMachine {...detail.sourceMachine} />
          ) : (
            <Muted>{MISSING}</Muted>
          )}
        </Row>
      </Group>

      <Group label="Källa">
        <Row label="Datakälla">
          {detail.dataSource.name}
          {provider ? (
            <Muted>
              {" · "}
              {provider}
            </Muted>
          ) : null}
        </Row>
        <Row label="Import">
          {imp ? (
            <span className="flex flex-col gap-1.5">
              <span>
                {imp.fileName ?? TRIGGER[imp.trigger] ?? imp.trigger}
                <Muted>
                  {" · "}
                  <span className="tnum">{at(imp.at, timeZone)}</span>
                </Muted>
              </span>
              {imp.rowNumber !== null ? (
                <span className="tnum text-sm text-muted">
                  Rad {formatInt(imp.rowNumber)} i filen
                </span>
              ) : null}
              {canOpenImport ? (
                <Link
                  href={`/datakallor/importer/${encodeURIComponent(imp.id)}`}
                  className="inline-flex w-fit items-center gap-1 rounded-xs text-sm text-fg underline decoration-line-control underline-offset-4 hover:decoration-fg max-md:tap"
                >
                  Öppna importen
                  <Icon name="arrowUpRight" size={12} />
                </Link>
              ) : null}
            </span>
          ) : (
            <Muted>Ingen import registrerad</Muted>
          )}
        </Row>
        <Row label="Sparad">
          <span className="tnum">{at(detail.createdAt, timeZone)}</span>
          {detail.lateInClosedPeriod ? (
            <span className="block pt-1 text-sm text-muted">
              Kom efter månadsstängning, ingår i nästa rapport.
            </span>
          ) : null}
        </Row>
      </Group>
      {detail.stockGap?.replacedBy ||
      detail.nayax?.replacedBy ||
      detail.replacesClosedGap ? null : testPurchase && detail.monthClosed ? (
        <p className="mt-6 border-t border-line pt-4 text-sm text-muted" data-month-closed>
          {MONTH_CLOSED_TEXT}
        </p>
      ) : testPurchase ? (
        <TestPurchaseButton key={detail.id} detail={detail} testPurchase={testPurchase} />
      ) : null}
    </div>
  );
}
