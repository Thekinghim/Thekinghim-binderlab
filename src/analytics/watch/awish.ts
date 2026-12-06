/**
 * Vakten för Awish per väg ("Om Awish krånglar", docs/operations.md).
 *
 * Varje del av Binderlab som pratar med Awish sparar vilken väg som fungerade
 * (public.awish_path_health, src/server/awish/health.ts). Här blir raderna larm och
 * statusrader:
 *
 *   lager       ingen väg på 30 min          kritisk  "Lagret har inte lästs sedan …"
 *   automater   ingen status på 30 min       varning  "Vi vet inte om automaterna är online …"
 *               på 2 h                        kritisk
 *   påfyllning  inloggningen fungerar inte   kritisk direkt
 *               väntar mer än 60 min          kritisk  "Påfyllningen … har inte nått Awish"
 *               väntar mer än ett dygn        kritisk  "… på över ett dygn" (egen nyckel:
 *                                                      Binderlab har slutat försöka själv)
 *               skickas aldrig (inte kopplad, varning  "Påfyllningen … nådde inte Awish"
 *               sändningen avstängd), senaste dygnet
 *
 * Fungerar reservvägen (webbpanelen) blir det bara en statusrad, inget larm och ingen push:
 * ägaren ska inte störas av något som Binderlab redan har löst. Orderna har ingen reservväg;
 * de larmar som förut (syncLine) men pekar på uppladdningen av orderlistan.
 *
 * Rent: inga anrop, ingen klocka.
 */

import type { WatchLevel, WatchLine, WhenText } from "./index";

export type AwishPathName =
  | "orders"
  | "machines"
  | "stock"
  | "merchant"
  | "push"
  | "goods"
  | "slots"
  | "campaigns"
  | "free_packs";

export type AwishRouteName = "open_api" | "webbpanelen" | "senast_kanda" | "manuell" | "ingen";

/** En rad ur public.awish_path_health. */
export interface AwishPathFacts {
  readonly sourceId: string;
  readonly path: AwishPathName;
  readonly activeRoute: AwishRouteName;
  readonly lastSuccessAt: string | null;
  readonly lastSuccessRoute: AwishRouteName | null;
  readonly lastAttemptAt: string | null;
  readonly lastErrorAt: string | null;
  readonly lastErrorKind: string | null;
  readonly lastErrorCode: number | null;
  /** Första felet i rad utan någon fungerande väg (null = någon väg fungerar). */
  readonly failingSince: string | null;
  readonly breakerRoute: AwishRouteName | null;
  readonly breakerOpenUntil: string | null;
  /** På reservvägen (webbpanelen) sedan, utan att Open API har fungerat. */
  readonly fallbackSince: string | null;
}

/** Påfyllningar som inte har nått Awish (automater vars senaste sändning felade). */
export interface AwishPushFacts {
  readonly pendingMachines: number;
  /** När den äldsta väntande sändningen felade (ISO), null utan väntande. */
  readonly oldestAt: string | null;
  /** När sändningen felade, per väntande automat (ISO). Saknas = bara den äldsta är känd. */
  readonly pendingSince?: readonly string[];
}

/** En automat som är kopplad till Awish: när facken senast lästes. */
export interface AwishLinkedStockFacts {
  /** Senaste lästa facken (ISO), null = aldrig. */
  readonly readAt: string | null;
  /** När automaten kopplades (ISO). */
  readonly linkedAt: string;
}

export interface AwishWatchFacts {
  readonly paths: readonly AwishPathFacts[];
  readonly push: AwishPushFacts | null;
  /** De kopplade automaterna och när de lästes (saknas = okänt). */
  readonly linkedStock?: readonly AwishLinkedStockFacts[] | null;
  /**
   * Påfyllningar som inget skickar till Awish (automation_log 'awish_push_manual': automaten
   * är inte kopplad i Awish, eller sändningen är avstängd): senaste per automat (ISO), utan
   * automater som har fått en lyckad sändning efteråt.
   */
  readonly manualAt?: readonly string[] | null;
}

const MINUTE_MS = 60_000;

/** Lagret: så länge utan någon väg innan det larmar. */
export const AWISH_STOCK_MAX_MINUTES = 30;
/** Automaternas status: varning efter, kritisk efter. */
export const AWISH_MACHINES_WARN_MINUTES = 30;
export const AWISH_MACHINES_CRIT_MINUTES = 120;
/** Påfyllningar som väntar längre än så (efter de automatiska försöken) larmar. */
export const AWISH_PUSH_MAX_MINUTES = 60;
/**
 * Väntande sändningar försöks igen automatiskt så här länge (samma gräns som
 * AUTO_RETRY_MAX_AGE_MS i src/server/awish/web-service.ts). Äldre väntar på Försök igen.
 */
export const AWISH_PUSH_AUTO_RETRY_HOURS = 24;
/** Påfyllningar som inte skickas till Awish larmar så här länge efter påfyllningen. */
export const AWISH_MANUAL_WINDOW_HOURS = 24;
/** Reservvägen längre än så: Kontroll säger "kontakta Awish". */
export const AWISH_FALLBACK_MAX_HOURS = 24;

/** Larmnycklarna (en per väg och organisation): `watch:awish:<väg>`. */
export const AWISH_WATCH_KEYS = [
  "awish:stock",
  "awish:machines",
  "awish:push",
  "awish:push-stopped",
  "awish:manual",
] as const;

function minutesSince(iso: string | null, now: Date): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.max(0, Math.floor((now.getTime() - t) / MINUTE_MS)) : null;
}

/** Felets art och gRPC-kod på enkel svenska ("Awish internt fel"). */
export function awishErrorText(kind: string | null, code: number | null = null): string {
  if (code === 13) return "Awish internt fel";
  if (code === 14) return "Awish svarar inte";
  if (code === 4) return "Awish svarar för långsamt";
  if (code === 8) return "Awish tar inte emot fler anrop just nu";
  switch (kind) {
    case "auth":
      return "inloggningen fungerar inte";
    case "unavailable":
      return "Awish svarar inte";
    case "timeout":
      return "Awish svarar för långsamt";
    case "server":
      return "Awish internt fel";
    case "invalid_response":
      return "Awish svarade med konstiga data";
    case "changed":
      return "Awish har ändrat något";
    case "not_found":
      return "finns inte i Awish";
    case "budget":
      return "tiden tog slut";
    case "rate_limited":
      return "Awish tar inte emot fler anrop just nu";
    case null:
    case undefined:
      return "okänt fel";
    default:
      return "okänt fel";
  }
}

/**
 * Sedan när vägen inte har fungerat alls (ingen väg): senaste lyckade, annars första felet.
 * null = någon väg fungerar.
 */
export function brokenSince(p: AwishPathFacts): string | null {
  if (!p.failingSince) return null;
  return p.lastSuccessAt ?? p.failingSince;
}

/** Den sämsta raden för vägen bland organisationens källor (längst utan fungerande väg). */
export function worstPath(
  paths: readonly AwishPathFacts[],
  path: AwishPathName,
): AwishPathFacts | null {
  let worst: AwishPathFacts | null = null;
  let worstMs = Infinity;
  for (const p of paths) {
    if (p.path !== path) continue;
    const since = brokenSince(p);
    const ms = since ? Date.parse(since) : Infinity;
    if (worst === null || ms < worstMs) {
      worst = p;
      worstMs = ms;
    }
  }
  return worst;
}

function line(
  key: string,
  level: WatchLevel,
  title: string,
  detail: string,
  href: string,
  action: string,
): WatchLine {
  return { key, level, title, detail, href, action };
}

/** "Lagret har inte lästs sedan …" när varken Open API eller webbpanelen har fungerat. */
export function awishStockLine(f: AwishWatchFacts, now: Date, when: WhenText): WatchLine | null {
  const p = worstPath(f.paths, "stock");
  if (!p) return null;
  const since = brokenSince(p);
  const minutes = minutesSince(since, now);
  // Vägen fungerar: kanske ändå inte för alla automater. Felar den men inte i 30 min än:
  // inget (det kritiska larmet kommer när det har hållit i sig).
  if (since === null) return awishStaleMachinesLine(f, p, when);
  if (minutes === null || minutes <= AWISH_STOCK_MAX_MINUTES) return null;
  const title = p.lastSuccessAt
    ? `Lagret har inte lästs sedan ${when(p.lastSuccessAt)}`
    : "Lagret har aldrig lästs från Awish";
  const why =
    p.lastErrorKind === "auth"
      ? "Inloggningen till webbpanelen fungerar inte. Byt lösenord i Datakällor."
      : `Varken Open API eller webbpanelen svarar (${awishErrorText(p.lastErrorKind, p.lastErrorCode)}).`;
  return line(
    "awish:stock",
    "critical",
    title,
    `${why} Fyll på och Lager visar senaste läsningen. Påfyllningar sparas som vanligt.`,
    "/datakallor#awish-halsa",
    "Öppna Datakällor",
  );
}

/**
 * Lagret läses, men inte för alla automater: "2 automater har inte lästs sedan 14:05". En
 * varning (inte kritisk): de andra automaterna och påfyllningarna fungerar.
 */
function awishStaleMachinesLine(
  f: AwishWatchFacts,
  p: AwishPathFacts,
  when: WhenText,
): WatchLine | null {
  // Lagret lästes senast vid lastSuccessAt; en automat som inte har lästs på 30 min före det
  // (eller aldrig sedan den kopplades) hänger efter medan de andra läses.
  if (!p.lastSuccessAt) return null;
  const lastOk = new Date(p.lastSuccessAt);
  const stale = (f.linkedStock ?? []).filter((m) => {
    const minutes = minutesSince(m.readAt ?? m.linkedAt, lastOk);
    return minutes !== null && minutes > AWISH_STOCK_MAX_MINUTES;
  });
  if (stale.length === 0) return null;
  const n = stale.length;
  const oldestAt = stale.reduce<string | null>(
    (o, m) => (m.readAt !== null && (o === null || m.readAt < o) ? m.readAt : o),
    null,
  );
  const who = n === 1 ? "En automat har" : `${n} automater har`;
  return line(
    "awish:stock",
    "warning",
    oldestAt
      ? `${who} inte lästs från Awish sedan ${when(oldestAt)}`
      : `${who} aldrig lästs från Awish`,
    "Lagret i de andra automaterna läses som vanligt. Fyll på visar senaste läsningen för dem. Se Datakällor.",
    "/datakallor#awish-halsa",
    "Öppna Datakällor",
  );
}

/** "Vi vet inte om automaterna är online sedan …" (bara Open API visar statusen). */
export function awishMachinesLine(f: AwishWatchFacts, now: Date, when: WhenText): WatchLine | null {
  const p = worstPath(f.paths, "machines");
  if (!p) return null;
  const since = brokenSince(p);
  const minutes = minutesSince(since, now);
  if (since === null || minutes === null || minutes <= AWISH_MACHINES_WARN_MINUTES) return null;
  return line(
    "awish:machines",
    minutes > AWISH_MACHINES_CRIT_MINUTES ? "critical" : "warning",
    `Vi vet inte om automaterna är online sedan ${when(since)}`,
    `Awish visar inte automaternas status (${awishErrorText(p.lastErrorKind, p.lastErrorCode)}). Larmen om automater som står still väntar så länge. Försäljning och lager hämtas ändå.`,
    "/datakallor#awish-halsa",
    "Öppna Datakällor",
  );
}

/** Inloggningen fungerar inte (direkt), eller påfyllningar som har väntat mer än 60 min. */
export function awishPushLine(f: AwishWatchFacts, now: Date, when: WhenText): WatchLine | null {
  const auth = f.paths.find(
    (p) =>
      p.path === "push" &&
      p.lastErrorKind === "auth" &&
      (p.failingSince !== null ||
        (p.breakerRoute === "webbpanelen" &&
          p.breakerOpenUntil !== null &&
          Date.parse(p.breakerOpenUntil) > now.getTime())),
  );
  if (auth) {
    return line(
      "awish:push",
      "critical",
      "Inloggningen till webbpanelen fungerar inte",
      "Påfyllningarna sparas i Binderlab men når inte Awish. Byt lösenord i Datakällor.",
      "/datakallor#awish",
      "Byt lösenord",
    );
  }
  const push = f.push;
  if (!push || push.pendingMachines === 0) return null;
  const minutes = minutesSince(push.oldestAt, now);
  if (minutes === null || minutes <= AWISH_PUSH_MAX_MINUTES) return null;
  const stopped = awishPushStoppedLine(push, minutes, now, when);
  if (stopped) return stopped;
  const n = push.pendingMachines;
  return line(
    "awish:push",
    "critical",
    n === 1
      ? "Påfyllningen i en automat har inte nått Awish"
      : `Påfyllningarna i ${n} automater har inte nått Awish`,
    `Sparat i Binderlab, väntar sedan ${when(push.oldestAt!)}. Binderlab försöker igen själv. Tryck Försök igen i Fyll på, eller skriv antalet i Awish.`,
    "/fyll-pa",
    "Öppna Fyll på",
  );
}

/**
 * Väntande sändningar äldre än ett dygn: Binderlab försöker inte längre själv
 * (retryPendingAwishPushesForAll), så raden får inte lova det. Egen nyckel, så att det blir
 * ett nytt larm och en ny push när de automatiska försöken slutar.
 */
function awishPushStoppedLine(
  push: AwishPushFacts,
  oldestMinutes: number,
  now: Date,
  when: WhenText,
): WatchLine | null {
  const limit = AWISH_PUSH_AUTO_RETRY_HOURS * 60;
  if (oldestMinutes <= limit) return null;
  const stopped = push.pendingSince
    ? push.pendingSince.filter((at) => (minutesSince(at, now) ?? 0) > limit).length
    : 1;
  if (stopped === 0) return null;
  const rest = Math.max(0, push.pendingMachines - stopped);
  const restText =
    rest === 0
      ? ""
      : rest === 1
        ? " En automat till väntar kortare tid, och den försöker Binderlab fortfarande med själv."
        : ` ${rest} automater till väntar kortare tid, och dem försöker Binderlab fortfarande med själv.`;
  return line(
    "awish:push-stopped",
    "critical",
    stopped === 1
      ? "Påfyllningen i en automat har inte nått Awish på över ett dygn"
      : `Påfyllningarna i ${stopped} automater har inte nått Awish på över ett dygn`,
    `Sparat i Binderlab, väntar sedan ${when(push.oldestAt!)}. Binderlab har slutat försöka själv (äldre än ett dygn). Kontrollera antalet och tryck Försök igen i Fyll på, eller skriv antalet i Awish.${restText}`,
    "/fyll-pa",
    "Öppna Fyll på",
  );
}

/**
 * Påfyllningar som sparades men som inget skickar till Awish (automaten är inte kopplad i
 * Awish, eller sändningen är avstängd). Påfyllaren fick veta det; ägaren behöver också veta,
 * annars står Awish kvar på det gamla antalet. En varning, senaste dygnet.
 */
export function awishManualLine(f: AwishWatchFacts, now: Date): WatchLine | null {
  const limit = AWISH_MANUAL_WINDOW_HOURS * 60;
  const n = (f.manualAt ?? []).filter((at) => {
    const m = minutesSince(at, now);
    return m !== null && m <= limit;
  }).length;
  if (n === 0) return null;
  return line(
    "awish:manual",
    "warning",
    n === 1
      ? "Påfyllningen i en automat nådde inte Awish"
      : `Påfyllningarna i ${n} automater nådde inte Awish`,
    "Påfyllningen är sparad i Binderlab, men automaten är inte kopplad i Awish eller sändningen till Awish är avstängd, så antalet skickas inte. Skriv antalet i Awish, och koppla automaten eller logga in i webbpanelen i Datakällor.",
    "/datakallor#awish",
    "Öppna Datakällor",
  );
}

/** Awish-raderna som larmar (lager, automater, påfyllningar). */
export function awishLines(f: AwishWatchFacts, now: Date, when: WhenText): WatchLine[] {
  return [
    awishStockLine(f, now, when),
    awishMachinesLine(f, now, when),
    awishPushLine(f, now, when),
    awishManualLine(f, now),
  ].filter((l): l is WatchLine => l !== null);
}

/**
 * Vägar där webbpanelen är den vanliga vägen (Open API kan inte skriva påfyllningar eller
 * varor): "via webbpanelen" är där inte en reserv, och ger ingen statusrad eller varning.
 */
export const AWISH_WEB_NATIVE_PATHS: ReadonlySet<AwishPathName> = new Set([
  "push",
  "goods",
  "slots",
]);

/** Vad raden heter för ägaren. */
export const AWISH_PATH_LABEL: Readonly<Record<AwishPathName, string>> = {
  orders: "Försäljning",
  machines: "Automaternas status",
  stock: "Lager i automaterna",
  merchant: "Awish-kontots slutdag",
  push: "Påfyllningar till Awish",
  goods: "Varor i Awish",
  slots: "Fack i webbpanelen",
  campaigns: "Kampanjer",
  free_packs: "Gratis-pack",
};

export interface AwishStatusLine {
  readonly key: string;
  readonly text: string;
}

/**
 * Statusrader (inget larm, ingen push): vägar där reservvägen fungerar just nu.
 * "Lager i automaterna läses via webbpanelen sedan 03:05 (Open API: Awish internt fel)."
 */
export function awishStatusLines(f: AwishWatchFacts, when: WhenText): AwishStatusLine[] {
  const out: AwishStatusLine[] = [];
  const seen = new Set<AwishPathName>();
  for (const p of f.paths) {
    if (seen.has(p.path) || AWISH_WEB_NATIVE_PATHS.has(p.path)) continue;
    if (p.activeRoute !== "webbpanelen" || p.failingSince !== null) continue;
    seen.add(p.path);
    const since = p.fallbackSince ? ` sedan ${when(p.fallbackSince)}` : "";
    const why = p.lastErrorKind
      ? ` (Open API: ${awishErrorText(p.lastErrorKind, p.lastErrorCode)})`
      : "";
    out.push({
      key: `awish-reserv:${p.path}`,
      text: `${AWISH_PATH_LABEL[p.path]}: via webbpanelen${since}${why}.`,
    });
  }
  return out;
}

/** Vägar som har gått på reservvägen längre än ett dygn. */
export function longFallbacks(
  paths: readonly AwishPathFacts[],
  now: Date,
  hours = AWISH_FALLBACK_MAX_HOURS,
): AwishPathFacts[] {
  return paths.filter((p) => {
    if (AWISH_WEB_NATIVE_PATHS.has(p.path)) return false;
    const m = minutesSince(p.fallbackSince, now);
    return m !== null && m > hours * 60 && p.activeRoute !== "open_api";
  });
}

// ---------------------------------------------------------------------------
// Hem och Drift: hur färsk datan är
// ---------------------------------------------------------------------------

export interface AwishFreshnessFacts {
  /** Senaste lyckade orderhämtningen (ISO). */
  readonly ordersAt: string | null;
  /** Senaste läsningen av facken (ISO), vilken väg som helst. */
  readonly stockAt: string | null;
  /** Vägen för facken just nu. */
  readonly stockVia: AwishRouteName | null;
}

/** "Försäljning 14:52 · Lager 14:50 (via webbpanelen)", null utan något att visa. */
export function awishFreshnessText(f: AwishFreshnessFacts, clock: WhenText): string | null {
  const parts: string[] = [];
  if (f.ordersAt) parts.push(`Försäljning ${clock(f.ordersAt)}`);
  if (f.stockAt) {
    const via = f.stockVia === "webbpanelen" ? " (via webbpanelen)" : "";
    parts.push(`Lager ${clock(f.stockAt)}${via}`);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

/**
 * Bannern på Hem när orderna inte har hämtats på 30 min: "Försäljningen är inte uppdaterad
 * sedan 14:52. Awish svarar inte. Ladda upp orderlistan i Datakällor."
 */
export function ordersBannerText(lastSuccessAt: string | null, when: WhenText): string {
  const since = lastSuccessAt
    ? `Försäljningen är inte uppdaterad sedan ${when(lastSuccessAt)}.`
    : "Försäljningen har inte hämtats från Awish än.";
  return `${since} Awish svarar inte. Ladda upp orderlistan i Datakällor.`;
}
