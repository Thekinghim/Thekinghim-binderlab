import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { wallClockIn } from "@/components/shell/period-state";
import { ButtonLink } from "@/components/v2/button";
import { Card } from "@/components/v2/card";
import { Notice } from "@/components/v2/notice";
import { V2Page } from "@/components/v2/shell/page";
import { formatDateTime } from "@/lib/format";
import { DEMO_MESSAGES } from "@/server/demo/guard";
import { loadStyrningPage, type KioskLogRow } from "@/server/kiosk/load";

import { currentViewer } from "../../_lib/session";
import { MachineStopCard } from "./_components/machine-stop-card";
import { RemoteCard } from "./_components/remote-card";
import { RetryParkedButton } from "./_components/retry-parked";
import { SalesCard } from "./_components/sales-card";
import { SlotsEditor } from "./_components/slots-editor";
import { StatusCard } from "./_components/status-card";

import "../../../drift/_components/ops.css";
import "../styr/styr.css";
import "./styrning.css";

export const metadata: Metadata = { title: "Styrning" };

type Params = Promise<{ automat: string }>;

const STATUS_TEXT: Record<KioskLogRow["status"], string> = {
  ok: "Klart",
  failed: "Misslyckades",
  unknown: "Okänt",
  pending: "Väntar",
  blocked: "Stoppad",
};

const FAULT_SEVERITY: Record<string, string> = {
  info: "Info",
  warning: "Varning",
  error: "Fel",
  critical: "Allvarligt",
};

const COMMAND_STATUS: Record<string, string> = {
  pending: "Väntar på automaten",
  applied: "Utfört",
  conflict: "Antalet hade ändrats",
  cancelled: "Avbrutet",
};

/**
 * Styrning för en automat med Egen app: läget, stopp, facken (titel, pris, kapacitet, antal),
 * antal till automaten och versionerna. Ägare och admin ändrar, läsaren ser; andra får 404.
 */
export default async function StyrningPage({ params }: { params: Params }) {
  const { automat } = await params;
  const viewer = await currentViewer();
  const data = await loadStyrningPage(viewer, decodeURIComponent(automat));
  if (!data) notFound();
  const { machine } = data;
  const back = `/automater/${encodeURIComponent(machine.code.toLowerCase())}`;
  const tz = viewer.organization.timezone;

  const crumb = (
    <nav aria-label="Brödsmulor" className="ops-bar max-[900px]:hidden">
      <Link href={back} className="ops-link text-v2-mute">
        <span aria-hidden>← </span>
        {machine.code}
      </Link>
    </nav>
  );

  if (data.kind !== "ready") {
    return (
      <V2Page title="Styrning" date={`${machine.code} · ${machine.name}`}>
        <div className="v2-stack">
          {crumb}
          <Notice
            tone="info"
            title={
              data.kind === "demo"
                ? DEMO_MESSAGES.integrations
                : `${machine.code} har ingen Egen app.`
            }
            action={
              data.kind === "not_paired" && data.canEdit ? (
                <ButtonLink href="/datakallor" size="sm" touch>
                  Datakällor
                </ButtonLink>
              ) : undefined
            }
          />
        </div>
      </V2Page>
    );
  }

  const nowDate = new Date();
  const now = wallClockIn(nowDate, tz);
  // Anslutningen står i Läge (en gång); sidhuvudets "Uppdaterad" är automatens senaste kontakt.
  return (
    <V2Page
      title="Styrning"
      date={`${machine.code} · ${machine.name}`}
      contact={{ at: data.device?.lastSeenAt ?? null }}
    >
      <div className="v2-stack">
        {crumb}
        {data.errors.map((e) => (
          <Notice key={e} tone="critical" title={e} />
        ))}

        <div className="flex flex-wrap gap-2">
          <ButtonLink href={`${back}/tema`} size="sm" touch>
            Skärmens tema
          </ButtonLink>
        </div>
        <StatusCard
          device={data.device}
          config={data.config}
          stopped={data.stopped}
          rollout={data.rollout}
          timeZone={tz}
          now={nowDate}
        />
        {data.device ? (
          <SalesCard
            machineId={machine.id}
            code={machine.code}
            ordersFrom={
              data.device.ordersFrom
                ? formatDateTime(wallClockIn(new Date(data.device.ordersFrom), tz), { now })
                : null
            }
            confirmed={data.device.confirmed}
            canEdit={data.canEdit}
          />
        ) : null}
        {data.canEdit ? (
          <MachineStopCard
            machineId={machine.id}
            code={machine.code}
            stopped={data.stopped !== null}
          />
        ) : null}
        {data.device?.confirmed ? (
          <RemoteCard
            machineId={machine.id}
            code={machine.code}
            canEdit={data.canEdit}
            online={data.device.online}
            slots={data.slots.map((s) => s.code)}
            vendLatch={data.device.latch?.vend ?? null}
            paymentLatch={data.device.latch?.payment ?? null}
            commands={data.remote}
            fileBase={`${back}/styrning/fil`}
          />
        ) : null}
        {data.faults.length > 0 ? (
          <Card title="Fel från automaten" id="fel">
            <ul className="kiosk-faults px-[18px] pt-2 pb-3 text-v2-sm max-[900px]:px-4">
              {data.faults.map((f) => (
                <li key={f.id} className="flex flex-wrap items-baseline gap-x-2">
                  <span className="tnum text-v2-mute">
                    {formatDateTime(wallClockIn(new Date(f.at), tz), { now })}
                  </span>
                  <b>{f.message ?? f.code}</b>
                  {f.slot ? <span>Fack {f.slot}</span> : null}
                  <span className={`styr-st ${f.cleared ? "ok" : f.active ? "failed" : "pending"}`}>
                    {f.cleared ? "Löst" : f.active ? FAULT_SEVERITY[f.severity] : "Tidigare"}
                  </span>
                  {f.message ? <span className="text-v2-mute">{f.code}</span> : null}
                </li>
              ))}
            </ul>
          </Card>
        ) : null}
        <SlotsEditor
          machineId={machine.id}
          code={machine.code}
          slots={data.slots}
          titles={data.titles}
          canEdit={data.canEdit}
          showPrices={data.showPrices}
          canCommand={data.canEdit && data.device?.confirmed === true}
          priceWarnings={data.priceWarnings}
          timeZone={tz}
        />

        <Card title="Antal till automaten" id="antal">
          {data.commands.length === 0 ? (
            <p className="px-[18px] pt-3 pb-4 text-v2-sm text-v2-mute max-[900px]:px-4">
              Inga påfyllningar, inventeringar eller svinn skickade ännu.
            </p>
          ) : (
            <ul className="styr-log">
              {data.commands.map((c) => (
                <li key={c.id}>
                  <span className="tnum text-v2-mute">
                    {formatDateTime(wallClockIn(new Date(c.at), tz), { now })}
                  </span>
                  <span>{COMMAND_STATUS[c.status] ?? c.status}</span>
                  <span className="min-w-0 truncate">
                    {c.text}
                    {c.status === "conflict" && c.deviceQuantity !== null
                      ? ` · automaten har ${c.deviceQuantity}`
                      : ""}
                  </span>
                  <span
                    className={`styr-st ${c.status === "applied" ? "ok" : c.status === "conflict" ? "failed" : "pending"}`}
                  >
                    {c.status === "applied"
                      ? "Klart"
                      : c.status === "conflict"
                        ? "Ej utfört"
                        : c.status === "cancelled"
                          ? "Avbrutet"
                          : "Väntar"}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Card>

        {data.canEdit ? (
          <Card title="Logg" id="logg">
            {data.parked.length > 0 ? (
              <div className="px-[18px] pt-3 max-[900px]:px-4">
                <Notice tone="warning" title="Händelser från automaten som inte gick att räkna in">
                  {data.parked.some((p) => p.kind === "order") ? (
                    <p className="mb-2">
                      Köp som inte räknats in blir varken order från automaten eller från Nayax.
                      Åtgärda felet och försök igen.
                    </p>
                  ) : null}
                  <ul className="kiosk-parked">
                    {data.parked.map((p) => (
                      <li key={p.seq}>
                        Nr {p.seq} ({p.kind}): {p.error}
                      </li>
                    ))}
                  </ul>
                  <div className="mt-2">
                    <RetryParkedButton machineId={machine.id} />
                  </div>
                </Notice>
              </div>
            ) : null}
            {data.log.length === 0 ? (
              <p className="px-[18px] pt-3 pb-4 text-v2-sm text-v2-mute max-[900px]:px-4">
                Inget skickat ännu.
              </p>
            ) : (
              <ul className="styr-log">
                {data.log.map((r) => (
                  <li key={r.id}>
                    <span className="tnum text-v2-mute">
                      {formatDateTime(wallClockIn(new Date(r.at), tz), { now })}
                    </span>
                    <span />
                    <span className="min-w-0 truncate">{r.what}</span>
                    <span className={`styr-st ${r.status}`}>{STATUS_TEXT[r.status]}</span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        ) : null}
      </div>
    </V2Page>
  );
}
