import Link from "next/link";
import { Suspense } from "react";

import { cache } from "@/server/request-cache";

import { loadSyncInfo, requireViewer } from "@/server/data/core";
import { STOCK_CRITICAL_MINUTES, stockToneOf } from "@/analytics/watch/data-status";
import { syncStamp } from "@/components/shell/sync-stamp";
import { StatusGlyph } from "@/components/ui/status-tag";
import { ShellSyncSnapshot } from "@/components/v2/shell/shell-context";
import { loadAwishFreshnessFor } from "@/server/monitoring/watch";

/**
 * Awish-färskheten för den inloggade, en gång per förfrågan (bannern och Senaste köp på Hem
 * läser samma). Fel som i loadAwishFreshnessFor; den som anropar fångar dem.
 */
export const loadAwishFreshness = cache(async () => loadAwishFreshnessFor(await requireViewer()));

/**
 * Hur färsk Awish-datan är (Drift): "Försäljning 14:52 · Lager 14:50 (via webbpanelen)", och
 * för ägare och admin en lugn rad per väg där reservvägen fungerar just nu ("Lager i
 * automaterna: via webbpanelen sedan 03:05 (Open API: Awish internt fel)."). Inget larm: det
 * Binderlab redan har löst ska inte störa. Ingenting utan Awish-källa; ett fel döljer raden.
 */
export async function AwishFreshnessLine({ className }: { className?: string }) {
  const f = await loadAwishFreshness().catch(() => null);
  if (!f || (!f.text && f.status.length === 0)) return null;
  return (
    <div className={className} data-awish-freshness>
      {f.text ? <p className="meta text-subtle">{f.text}</p> : null}
      {f.status.length > 0 ? (
        <ul className="mt-1 flex flex-col gap-0.5" data-awish-reserv>
          {f.status.map((s) => (
            <li key={s.key} className="text-sm text-muted">
              <Link prefetch={false} href="/datakallor#awish-halsa" className="hover:text-fg">
                {s.text}
              </Link>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/**
 * Bannern på Hem när försäljningen inte har hämtats på 30 min: "Försäljningen är inte
 * uppdaterad sedan 14:52. Awish svarar inte. Ladda upp orderlistan i Datakällor." Bara
 * ägare och admin. Ingenting när allt fungerar; ett fel döljer bannern.
 */
export async function AwishOrdersBanner({ className }: { className?: string }) {
  const [f, sync] = await Promise.all([
    loadAwishFreshness().catch(() => null),
    loadSyncInfo().catch(() => null),
  ]);
  // Skalet (sidhuvudet, chipet, punkten på Mer) ritas inte om när man byter sida i appen: samma
  // läsning som bannern går dit, så att de aldrig säger olika saker på samma skärm.
  const snapshot = sync ? (
    <ShellSyncSnapshot
      syncedAt={(sync.fetchedAt ?? sync.syncedAt) || undefined}
      syncState={sync.state}
      checkedAt={new Date().toISOString()}
    />
  ) : null;
  if (!f?.banner) return snapshot;
  return (
    <>
      {snapshot}
      <p className={className} data-awish-banner>
        <Link
          prefetch={false}
          href="/datakallor#ladda-upp"
          role="alert"
          className="inline-flex min-h-11 w-full items-center gap-2.5 rounded-sm border border-signal-line bg-surface px-4 py-2.5 text-base text-fg hover:bg-hover"
        >
          <span aria-hidden className="inline-block size-2 shrink-0 bg-signal" />
          {f.banner}
        </Link>
      </p>
    </>
  );
}

/**
 * "Awish läst 14:50" (Lager och Automater): när lagret i automaterna senast lästes från Awish
 * (den automat som lästes längst sedan). Gult efter 30 min, rött med en kort förklaring efter
 * 2 h. Alla roller (inga belopp). Ingenting utan Awish-automater; ett fel döljer raden.
 */
export async function AwishStockLine({ timeZone, now }: { timeZone: string; now: string }) {
  const f = await loadAwishFreshness().catch(() => null);
  const at = f?.stockAt ?? null;
  if (!at) return null;
  const nowDate = new Date(now);
  const stamp = syncStamp(at, nowDate, timeZone);
  if (!stamp) return null;
  const tone = stockToneOf(at, nowDate);
  if (tone === "ok") {
    return (
      <p className="meta text-subtle" data-awish-stock="ok">
        Awish läst {stamp}
      </p>
    );
  }
  const hours = Math.floor(STOCK_CRITICAL_MINUTES / 60);
  return (
    <p
      className={
        tone === "critical"
          ? "flex items-center gap-2 text-sm font-[550] text-v2-crit-text"
          : "flex items-center gap-2 text-sm font-[550] text-v2-warn-text"
      }
      data-awish-stock={tone}
      role="status"
    >
      <StatusGlyph status={tone} size={6} />
      <span>
        Awish läst {stamp}
        {tone === "critical"
          ? ` – lagret kan vara fel, Awish har inte lästs på över ${hours} h.`
          : ""}
      </span>
    </p>
  );
}

/**
 * Datastatusen under rubriken (V2Page `status`) på sidorna med kronor eller lager: samma banner
 * som Hem när försäljningen inte hämtas ("Försäljningen är inte uppdaterad sedan 14:52. Awish
 * svarar inte. …", ägare och admin), och med `stock` lagrets lästid (Lager och Automater).
 */
export function DataStatus({
  stock = false,
  timeZone,
  now,
}: {
  stock?: boolean;
  timeZone: string;
  now: string;
}) {
  return (
    <>
      {/* Egen gräns: bannern (oftast ingenting) håller inte upp resten av sidan. */}
      <Suspense fallback={null}>
        <AwishOrdersBanner />
      </Suspense>
      {stock ? (
        <Suspense fallback={null}>
          <AwishStockLine timeZone={timeZone} now={now} />
        </Suspense>
      ) : null}
    </>
  );
}
