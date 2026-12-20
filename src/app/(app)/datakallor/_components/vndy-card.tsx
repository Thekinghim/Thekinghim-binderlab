"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import type React from "react";

import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/field";
import { Panel } from "@/components/ui/frame";
import { StatusGlyph, type Status } from "@/components/ui/status-tag";
import { useToast } from "@/components/ui/toast";
import { formatInt } from "@/lib/format";
import type { VndyMachinePanel, VndyPanelData, VndyProductPanel } from "@/server/vndy/manage";

import { formatWhen, plural } from "../_lib/display";
import {
  mapVndyProduct,
  pollVndyNow,
  retryVndyPush,
  saveVndyToken,
  testVndyConnection,
} from "../vndy-actions";

/** Vndys egen adminsida (fack, varor, token). */
const VNDY_ADMIN_URL = "https://api.vndy.se/admin";

function kr(ore: number): string {
  return `${new Intl.NumberFormat("sv-SE", { maximumFractionDigits: 2 }).format(ore / 100)} kr`;
}

function Row({ status, children }: { status: Status; children: React.ReactNode }) {
  return (
    <p className="flex items-start gap-2 text-sm text-muted">
      <StatusGlyph status={status} />
      <span>{children}</span>
    </p>
  );
}

const NEW_TITLE = "__ny";
const NO_TITLE = "";
const IGNORE = "__koppla-inte";

/** Varan saknar titel och ägaren har inte valt "Koppla inte". */
function needsTitle(p: VndyProductPanel): boolean {
  return !p.titleId && p.match !== "none";
}

function machineStatus(m: VndyMachinePanel): Status {
  if (m.connected === false) return "offline";
  if (m.lastPush?.status === "failed") return "warning";
  if (m.health && (m.health.doorOpen || m.health.openIssues > 0)) return "warning";
  return m.machine ? "ok" : "neutral";
}

function MachineRow({
  m,
  when,
  onRetry,
  retrying,
  disabled,
}: {
  m: VndyMachinePanel;
  when: (iso: string | null) => string;
  /** "Försök igen" för en sändning som inte gick fram (saknas när sändningen är avstängd). */
  onRetry?: (machineId: string) => void;
  retrying: boolean;
  disabled: boolean;
}) {
  const parts: string[] = [];
  parts.push(
    m.connected === false ? "Inte ansluten" : m.connected ? "Ansluten" : "Anslutning okänd",
  );
  if (m.lastSeen && m.connected === false) parts.push(`senast sedd ${when(m.lastSeen)}`);
  if (m.health?.doorOpen) parts.push("dörren öppen");
  if (m.health?.temperature !== null && m.health?.temperature !== undefined) {
    parts.push(
      `${new Intl.NumberFormat("sv-SE", { maximumFractionDigits: 1 }).format(m.health.temperature)} °C`,
    );
  }
  if (m.health && m.health.openIssues > 0) {
    parts.push(
      `${plural(m.health.openIssues, "öppet ärende", "öppna ärenden")}${m.health.firstIssue ? ` (${m.health.firstIssue})` : ""}`,
    );
  }
  if (m.stockReadAt) parts.push(`facken lästa ${when(m.stockReadAt)}`);
  if (m.unmappedSlots && m.unmappedSlots > 0) {
    parts.push(`${plural(m.unmappedSlots, "fack", "fack")} med vara utan titel`);
  }
  return (
    <li className="flex flex-col gap-0.5 border-t border-v2-line pt-2 first:border-t-0 first:pt-0">
      <div className="flex items-start gap-2 text-sm">
        <StatusGlyph status={machineStatus(m)} />
        <span className="font-[600] text-v2-ink">
          {m.machine ? `${m.machine.code} · ${m.machine.name || m.name}` : m.name}
        </span>
        <span className="text-subtle">
          {m.machine ? (m.machine.store ? `i ${m.machine.store}` : "ingen butik") : "inte kopplad"}
        </span>
      </div>
      <p className="pl-6 text-xs text-subtle">
        Vndy-id {m.externalId}
        {m.vmNumber ? ` · nr ${m.vmNumber}` : ""} · {parts.join(" · ")}
      </p>
      {m.lastPush ? (
        <p
          className={`pl-6 text-xs ${m.lastPush.status === "failed" ? "text-v2-crit-text" : "text-subtle"}`}
        >
          {m.lastPush.status === "failed"
            ? `Väntar: antalet gick inte fram till Vndy ${when(m.lastPush.at)}${m.lastPush.error ? ` (${m.lastPush.error.replace(/[.!\s]+$/, "")})` : ""}. Sparat i Binderlab; appen försöker igen själv.`
            : m.lastPush.status === "ok"
              ? `Antalet skickat till Vndy ${when(m.lastPush.at)}.`
              : `Vndy hade rätt antal ${when(m.lastPush.at)}.`}
        </p>
      ) : null}
      {m.lastPush?.status === "failed" && m.machine && onRetry ? (
        <div className="pl-6">
          <Button
            type="button"
            size="sm"
            loading={retrying}
            disabled={disabled}
            onClick={() => onRetry(m.machine!.id)}
          >
            Försök igen
          </Button>
        </div>
      ) : null}
    </li>
  );
}

function ProductRow({
  p,
  titles,
  disabled,
  onMap,
}: {
  p: VndyProductPanel;
  titles: ReadonlyArray<{ id: string; name: string }>;
  disabled: boolean;
  onMap: (productId: string, titleId: string | null | "new" | "none") => void;
}) {
  const label = `${p.name ?? p.productId}${p.priceOre !== null ? ` · ${kr(p.priceOre)}` : ""}`;
  const hint =
    p.match === "none"
      ? "Kopplas inte (ingen titel, räknas inte i saldot eller i Att göra)"
      : !p.titleId
        ? [
            "Ingen titel",
            p.inLane ? "ligger i ett fack (räknas inte i saldot)" : null,
            p.untitledOrders > 0
              ? `${plural(p.untitledOrders, "köp väntar", "köp väntar")} på titeln`
              : null,
          ]
            .filter(Boolean)
            .join(" · ") + " – välj en"
        : p.match === "manual"
          ? "Vald av er"
          : "Automatiskt på namnet – välj en annan, eller ”Koppla inte” om den är fel";
  const options = [
    { value: NO_TITLE, label: "Ingen titel än (koppla automatiskt på namnet)" },
    { value: IGNORE, label: "Koppla inte (fel titel, eller inte ett kort)" },
    ...(p.name ? [{ value: NEW_TITLE, label: `Ny titel: ${p.name}` }] : []),
    ...titles.map((t) => ({ value: t.id, label: t.name })),
  ];
  return (
    <Select
      label={label}
      hint={hint}
      options={options}
      value={p.match === "none" ? IGNORE : (p.titleId ?? NO_TITLE)}
      disabled={disabled}
      onChange={(e) => {
        const v = e.target.value;
        onMap(
          p.productId,
          v === NO_TITLE ? null : v === IGNORE ? "none" : v === NEW_TITLE ? "new" : v,
        );
      }}
    />
  );
}

/**
 * Kortet "Vndy" under Datakällor: token (bara de fyra sista tecknen visas), Testa anslutningen,
 * Hämta nu, automaterna med koppling och hälsa, och varorna med koppling till titlar.
 * `newMachines` är korten "Ny automat hittad" för Vndys okopplade automater (servern ritar dem).
 */
export function VndyCard({
  data,
  demo,
  timeZone,
  now,
  newMachines,
}: {
  data: VndyPanelData;
  demo: boolean;
  timeZone: string;
  now: string;
  newMachines?: React.ReactNode;
}) {
  const router = useRouter();
  const toast = useToast();
  const [pending, start] = useTransition();
  const [busy, setBusy] = useState<string | null>(null);
  const [token, setToken] = useState("");
  // Listan öppnas när en vara saknar titel, men stängs inte av sig själv när den sista får en.
  const [productsOpen, setProductsOpen] = useState(
    () => data.source?.products.some(needsTitle) ?? false,
  );

  if (demo) {
    return (
      <Panel className="flex flex-col gap-2" id="vndy">
        <h3 className="text-v2-md font-[650] text-v2-ink">Vndy</h3>
        <p className="text-sm text-muted">
          Det här är en demo – kopplingar till Awish och andra tjänster är avstängda.
        </p>
      </Panel>
    );
  }

  const source = data.source;
  const nowDate = new Date(now);
  const when = (iso: string | null) => (iso ? formatWhen(iso, timeZone, nowDate) : "");

  const run = (kind: string, fn: () => Promise<{ ok: boolean; message: string }>) => {
    setBusy(kind);
    start(async () => {
      try {
        const r = await fn();
        toast({ title: r.message, tone: r.ok ? "ok" : "critical" });
        router.refresh();
      } finally {
        setBusy(null);
      }
    });
  };

  const tokenSaved = Boolean(source?.tokenSavedAt);
  const failing = Boolean(
    source?.lastErrorAt && (!source.lastOkAt || source.lastErrorAt > source.lastOkAt),
  );
  const status: Status = !tokenSaved
    ? "neutral"
    : failing || source?.status === "error"
      ? "critical"
      : source?.lastOkAt
        ? "ok"
        : "neutral";
  const unmappedProducts = source?.products.filter(needsTitle).length ?? 0;
  // Samma tal som Att göra: varor utan titel i facken i kopplade automater.
  const unmappedInLanes = source?.products.filter((p) => needsTitle(p) && p.inLane).length ?? 0;
  const unmappedSummary =
    unmappedInLanes > 0
      ? ` · ${formatInt(unmappedInLanes)} i facken utan titel${
          unmappedProducts > unmappedInLanes ? ` (${formatInt(unmappedProducts)} totalt)` : ""
        }`
      : unmappedProducts > 0
        ? ` · ${formatInt(unmappedProducts)} utan titel`
        : "";

  return (
    <Panel className="flex flex-col gap-4" id="vndy">
      <div className="flex flex-col gap-1">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="text-v2-md font-[650] text-v2-ink">Vndy</h3>
          <a
            href={VNDY_ADMIN_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-h-11 items-center text-sm text-fg underline underline-offset-4"
          >
            Öppna Vndys adminsida ↗
          </a>
        </div>
        <p className="text-sm text-muted">
          Automater från Vndy: köpen blir order, antalen i facken blir inventeringar och
          anslutningen syns under Drift. Hämtas automatiskt var femte minut.
          {source?.pushEnabled
            ? " Påfyllningar och inventeringar i appen skickas till Vndy direkt (antalet i facket)."
            : " Bara läsning: påfyllningar i appen skickas inte till Vndy."}
        </p>
        <Row status={status}>
          {!tokenSaved
            ? "Ingen token sparad."
            : failing
              ? `Fungerar inte: ${source?.lastError ?? "okänt fel"} (${when(source?.lastErrorAt ?? null)})`
              : source?.lastOkAt
                ? `Hämtar · senast ${when(source.lastOkAt)}${source.clientName ? ` · ${source.clientName}` : ""}`
                : `Token sparad${source?.tokenLast4 ? ` (…${source.tokenLast4})` : ""}, inte hämtat än`}
        </Row>
        {source && source.transactions > 0 ? (
          <Row
            status={
              source.untitledOrders > 0 ||
              source.refundOpen > 0 ||
              source.needsRefund > 0 ||
              source.stale > 0
                ? "warning"
                : "ok"
            }
          >
            {plural(source.transactions, "köp inläst", "köp inlästa")}
            {source.latestSaleAt ? `, senaste ${when(source.latestSaleAt)}` : ""}
            {source.pending > 0 ? ` · ${formatInt(source.pending)} väntar på Vndy` : ""}
            {source.needsRefund > 0
              ? ` · ${formatInt(source.needsRefund)} ska återbetalas (okänt hur många pack som lämnades ut, kontrollera i Vndy)`
              : ""}
            {source.stale > 0
              ? ` · ${formatInt(source.stale)} fick aldrig slutstatus på 30 dagar (räknas inte, kontrollera i Vndy)`
              : ""}
            {source.untitledOrders > 0
              ? ` · ${formatInt(source.untitledOrders)} utan titel (koppla varorna nedan)`
              : ""}
            {source.refundOpen > 0
              ? ` · ${formatInt(source.refundOpen)} återbetalda i en stängd månad (kontrollera i Order; ett köp som väntade på återbetalning räknas redan inte i butikens ersättning, registrera ingen återbetalning för det)`
              : ""}
          </Row>
        ) : null}
        {source && source.missingScopes.length > 0 ? (
          <Row status="warning">
            Token saknar behörigheten {source.missingScopes.join(", ")}. Be Vndy om en ny token.
          </Row>
        ) : null}
        {source && !source.pushEnabled ? (
          <Row status="neutral">
            Appen skriver inte till Vndy. Fyll i påfyllningar i Vndy också: Vndys antal i facken
            läses var femte minut. En påfyllning som bara görs i Vndy dras ur lagret som för Awish.
          </Row>
        ) : null}
      </div>

      <form
        className="flex flex-col gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          run("save", async () => {
            const r = await saveVndyToken({ token });
            if (r.ok) setToken("");
            return r.ok ? { ok: true, message: "Token sparad." } : { ok: false, message: r.error };
          });
        }}
      >
        <Input
          label="API-token"
          name="vndyToken"
          type="password"
          autoComplete="new-password"
          spellCheck={false}
          value={token}
          placeholder={
            tokenSaved ? `Sparad${source?.tokenLast4 ? ` (…${source.tokenLast4})` : ""}` : "vndy_…"
          }
          onChange={(e) => setToken(e.target.value)}
        />
        <p className="text-xs text-subtle">
          Token får ni av Vndy. Den sparas krypterad och visas aldrig igen, bara de fyra sista
          tecknen.
        </p>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" loading={busy === "save"} disabled={pending || token.trim() === ""}>
            Spara token
          </Button>
          <Button
            type="button"
            loading={busy === "test"}
            disabled={pending || !tokenSaved}
            onClick={() =>
              run("test", async () => {
                const r = await testVndyConnection();
                if (!r.ok) return { ok: false, message: r.error };
                const missing =
                  r.data.missingScopes.length > 0
                    ? ` Saknar behörighet: ${r.data.missingScopes.join(", ")}.`
                    : "";
                return {
                  ok: true,
                  message: `Anslutningen fungerar: ${plural(r.data.machines, "automat", "automater")} hos Vndy.${missing}`,
                };
              })
            }
          >
            Testa anslutningen
          </Button>
          <Button
            type="button"
            loading={busy === "poll"}
            disabled={pending || !tokenSaved}
            onClick={() =>
              run("poll", async () => {
                const r = await pollVndyNow();
                return r.ok
                  ? {
                      ok: true,
                      message: `Hämtat från Vndy: ${plural(r.data.created, "ny order", "nya order")}${r.data.counts > 0 ? `, ${plural(r.data.counts, "nytt antal", "nya antal")}` : ""}.`,
                    }
                  : { ok: false, message: r.error };
              })
            }
          >
            Hämta nu
          </Button>
        </div>
        {source?.lastSyncedAt ? (
          <p className="text-xs text-subtle">Senaste hela hämtning {when(source.lastSyncedAt)}.</p>
        ) : null}
      </form>

      {source && source.machines.length > 0 ? (
        <div className="flex flex-col gap-2">
          <h4 className="text-sm font-[650] text-v2-ink">Automater</h4>
          <ul className="flex flex-col gap-2">
            {source.machines.map((m) => (
              <MachineRow
                key={m.id}
                m={m}
                when={when}
                retrying={busy === `retry:${m.machine?.id ?? ""}`}
                disabled={pending}
                onRetry={
                  source.pushEnabled
                    ? (machineId) =>
                        run(`retry:${machineId}`, async () => {
                          const r = await retryVndyPush({ machineId });
                          return r.ok
                            ? { ok: true, message: r.data.message }
                            : { ok: false, message: r.error };
                        })
                    : undefined
                }
              />
            ))}
          </ul>
          {source.machines.some((m) => !m.machine) ? (
            <p className="text-xs text-subtle">
              En automat som inte är kopplad får en ny kod och butik nedan, eller kopplas till en
              befintlig automat under Koppla automater. Köpen som redan lästs in följer med.
            </p>
          ) : null}
        </div>
      ) : null}

      {newMachines}

      {source && source.products.length > 0 ? (
        <details
          className="flex flex-col gap-2"
          open={productsOpen}
          onToggle={(e) => setProductsOpen(e.currentTarget.open)}
          id="vndy-varor"
        >
          <summary className="cursor-pointer text-sm text-muted hover:text-fg">
            Varor och titlar
            {unmappedSummary}
          </summary>
          <p className="mt-2 text-xs text-subtle">
            Varorna kopplas automatiskt till titeln med samma namn, också utan ”Booster Pack” och
            med små stavfel när bara en titel passar (bundle, ETB och tin kopplas aldrig). Välj
            titel för varorna som saknar en; köpen för varan får titeln (inte i stängda månader) och
            facken räknas i saldot. Är en automatisk titel fel, eller är varan inte ett kort
            (dryck), välj ”Koppla inte”: då kopplas den aldrig automatiskt och syns inte i Att göra.
            Köp som redan fått titeln behåller den.
          </p>
          <div className="mt-2 flex flex-col gap-3">
            {source.products.map((p) => (
              <ProductRow
                key={p.productId}
                p={p}
                titles={source.titles}
                disabled={pending}
                onMap={(productId, titleId) =>
                  run(`map:${productId}`, async () => {
                    const r = await mapVndyProduct({ productId, titleId });
                    if (!r.ok) return { ok: false, message: r.error };
                    return {
                      ok: true,
                      message: r.data.ignored
                        ? "Sparat. Varan kopplas inte."
                        : r.data.titleId === null
                          ? "Kopplingen borttagen. Varan kopplas på namnet igen."
                          : r.data.retitled > 0
                            ? `Sparat. ${plural(r.data.retitled, "order fick", "order fick")} titeln.`
                            : "Sparat.",
                    };
                  })
                }
              />
            ))}
          </div>
        </details>
      ) : null}
    </Panel>
  );
}
