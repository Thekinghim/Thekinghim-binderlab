"use client";

import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  startTransition,
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";

import {
  carriedQuery,
  describePeriod,
  parsePeriod,
  parseScope,
  parseVmbView,
  PERIOD_COOKIE,
  PERIOD_COOKIE_MAX_AGE,
  periodCookieValue,
  periodQuery,
  withPeriodHref,
  STORE_SHARE_COOKIE,
  STORE_SHARE_PARAM,
  VMB_PARAM,
  withPeriod,
  withScope,
  withStoreShareView,
  withVmbView,
  type ParseOptions,
  type PeriodDescription,
  type PeriodSelection,
  type ResolvedPeriod,
  type Scope,
} from "./period-state";
import { useShellNavigation } from "./shell-navigation";

/**
 * Klienthooks för skalets URL-tillstånd. Alla läser useSearchParams, så en
 * förrenderad sida måste ha en <Suspense> runt komponenten som anropar dem
 * (AppShell gör det för sina egna delar).
 */

const noop = () => () => {};

/**
 * "Nu" som är stabilt under hydrering: servern och första klientrenderingen
 * får samma dag (lokal tid i bolagets tidszon räknas i parsePeriod).
 */
function useNow(): Date {
  const ms = useSyncExternalStore(
    noop,
    () => Math.floor(Date.now() / 60_000) * 60_000,
    () => Math.floor(Date.now() / 60_000) * 60_000,
  );
  return useMemo(() => new Date(ms), [ms]);
}

/**
 * Sökparametrarna och en setter som skriver tillbaka till URL:en.
 *
 * Inne i AppShell går skrivningen via skalets navigering (./shell-navigation): medan
 * servern räknar är det den väntande adressen som gäller här, så att knappen,
 * periodraden och filtren visar valet direkt, och ett nytt val alltid utgår från det
 * senaste (inte från URL:en som ännu inte bytts).
 */
function useQuery(): [URLSearchParams, (next: URLSearchParams) => void] {
  const router = useRouter();
  const pathname = usePathname();
  const sp = useSearchParams();
  const nav = useShellNavigation();
  const target = nav?.target ?? null;
  const params = useMemo(() => {
    if (target) {
      const url = new URL(target, "http://x");
      if (url.pathname === pathname) return new URLSearchParams(url.search);
    }
    return new URLSearchParams(sp.toString());
  }, [sp, target, pathname]);
  const navReplace = nav?.replace;
  const replace = useCallback(
    (next: URLSearchParams) => {
      const q = next.toString();
      const href = q ? `${pathname}?${q}` : pathname;
      if (navReplace) navReplace(href);
      else router.replace(href, { scroll: false });
    },
    [router, pathname, navReplace],
  );
  return [params, replace];
}

export type UsePeriodResult = ResolvedPeriod &
  PeriodDescription & {
    setPeriod: (selection: PeriodSelection) => void;
  };

/** Periodvalet ur URL:en, med jämförelse och en setter som skriver tillbaka. */
export function usePeriod(options: Omit<ParseOptions, "now"> = {}): UsePeriodResult {
  const [sp, replace] = useQuery();
  const now = useNow();
  const { timeZone, earliest } = options;
  const resolved = useMemo(
    () => parsePeriod(sp, { now, timeZone, earliest }),
    [sp, now, timeZone, earliest],
  );
  const setPeriod = useCallback(
    (selection: PeriodSelection) => {
      writePeriodCookie(selection);
      replace(withPeriod(sp, selection));
    },
    [replace, sp],
  );
  return { ...resolved, ...describePeriod(resolved), setPeriod };
}

/**
 * Sparar periodvalet i kakan (PERIOD_COOKIE) som proxyn läser, så att nästa periodsida
 * (PERIOD_PAGES) visar samma period även när länken saknar ?period. Standardvalet tar bort den.
 */
export function writePeriodCookie(selection: PeriodSelection): void {
  try {
    const value = periodCookieValue(selection);
    document.cookie = value
      ? `${PERIOD_COOKIE}=${encodeURIComponent(value)}; path=/; max-age=${PERIOD_COOKIE_MAX_AGE}; samesite=lax`
      : `${PERIOD_COOKIE}=; path=/; max-age=0; samesite=lax`;
  } catch {
    // Kakor avstängda: valet gäller ändå sidan (och följer med i menyns länkar).
  }
}

/** Globalt filter på butik och automat (?butik=, ?automat=). */
export function useScope(): Scope & { setScope: (scope: Partial<Scope>) => void } {
  const [sp, replace] = useQuery();
  const scope = useMemo(() => parseScope(sp), [sp]);
  const setScope = useCallback(
    (next: Partial<Scope>) => replace(withScope(sp, next)),
    [replace, sp],
  );
  return { ...scope, setScope };
}

/** Nyckeln i localStorage för användarens senaste val av "Med VMB". */
export function vmbStorageKey(userKey: string): string {
  return `binderlab:vmb:${userKey}`;
}

function readStored(key: string | null): "1" | "0" | null {
  if (!key) return null;
  try {
    const v = window.localStorage.getItem(key);
    return v === "1" || v === "0" ? v : null;
  } catch {
    return null;
  }
}

function writeStored(key: string | null, on: boolean): void {
  if (!key) return;
  try {
    window.localStorage.setItem(key, on ? "1" : "0");
  } catch {
    // Privat läge eller blockerad lagring: valet gäller bara URL:en.
  }
}

/**
 * Vyknappen "Med VMB" (?vmb=1). Valet minns per användare i localStorage (`userKey`):
 * saknas parametern i URL:en och användaren senast valde på, sätts den. En länk med
 * ?vmb=1 visar alltid vyn med VMB.
 */
export function useVmbView(userKey: string | null): {
  on: boolean;
  setOn: (on: boolean) => void;
} {
  const [sp, replace] = useQuery();
  const on = parseVmbView(sp);
  const key = userKey ? vmbStorageKey(userKey) : null;
  const hasParam = sp.has(VMB_PARAM);
  useEffect(() => {
    if (!hasParam && readStored(key) === "1") replace(withVmbView(sp, true));
    // Bara när sidan öppnas eller parametern försvinner, inte vid varje annat val.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, hasParam]);
  const setOn = useCallback(
    (next: boolean) => {
      writeStored(key, next);
      replace(withVmbView(sp, next));
    },
    [key, replace, sp],
  );
  return { on, setOn };
}

/**
 * Sparar vyknappen "Visa butikernas andel" i kakan (STORE_SHARE_COOKIE) som proxyn läser, så
 * att valet gäller på alla sidor, även när en länk saknar ?andel. Av = kakan tas bort.
 */
export function writeStoreShareCookie(on: boolean): void {
  try {
    document.cookie = on
      ? `${STORE_SHARE_COOKIE}=1; path=/; max-age=${60 * 60 * 24 * 365}; samesite=lax`
      : `${STORE_SHARE_COOKIE}=; path=/; max-age=0; samesite=lax`;
  } catch {
    // Kakor avstängda: valet följer ändå med i URL:en (?andel=1).
  }
}

/** Är kakan med vyknappens val på ("1") i den här webbläsaren? */
export function readStoreShareCookie(): boolean {
  try {
    return document.cookie.split(/;\s*/).includes(`${STORE_SHARE_COOKIE}=1`);
  } catch {
    return false;
  }
}

/**
 * Vyknappen "Visa butikernas andel" (Före andel / Efter andel). `serverOn` är förfrågans
 * läge (requestStoreShareState: adressen, personens sparade val eller kakan), samma som
 * siffrorna på sidan räknades med.
 *
 * Ett klick sparar valet på personen (`save`, saveStoreShareView), så att datorn och telefonen
 * visar samma tal, skriver kakan (snabb kopia) och räknar om sidan. En ?andel i adressen
 * tas bort, annars skulle länken gå före valet. Går valet inte att spara gäller det ändå
 * den här sidan (?andel=1, som förut).
 */
export function useStoreShareView(
  serverOn: boolean,
  /** Sparar valet på personen (server action; skickas in, så att den här filen är ren klientkod). */
  save: (input: { on: boolean }) => Promise<{ ok: boolean }>,
): {
  on: boolean;
  setOn: (on: boolean) => void;
} {
  const [sp, replace] = useQuery();
  const router = useRouter();
  // Visas direkt vid klick, tills servern har räknat om sidan med det nya läget.
  const [pending, setPending] = useState<boolean | null>(null);
  if (pending !== null && pending === serverOn) setPending(null);
  const on = pending ?? serverOn;
  const setOn = useCallback(
    (next: boolean) => {
      writeStoreShareCookie(next);
      setPending(next);
      void save({ on: next })
        .catch(() => ({ ok: false as const }))
        .then((saved) => {
          if (!saved.ok) {
            replace(withStoreShareView(sp, next));
          } else if (sp.has(STORE_SHARE_PARAM)) {
            const q = new URLSearchParams(sp);
            q.delete(STORE_SHARE_PARAM);
            replace(q);
          } else {
            startTransition(() => router.refresh());
          }
        });
    },
    [replace, router, save, sp],
  );
  return { on, setOn };
}

/** "?period=7d&butik=s1" att hänga på interna länkar så att vyn följer med. */
export function useCarriedQuery(): string {
  const [sp] = useQuery();
  return useMemo(() => carriedQuery(sp), [sp]);
}

/**
 * Menyns länk med periodvalet ("/pengar?period=igar") när länken går till en periodsida
 * (PERIOD_PAGES), så att valet följer med utan omväg via proxyn. Andra länkar orörda.
 */
export function usePeriodHref(href: string): string {
  const [sp] = useQuery();
  return useMemo(() => withPeriodHref(href, periodQuery(sp)), [href, sp]);
}
