/**
 * Brödsmulorna i toppbaren för appens sidor: organisationen, huvudfliken, underfliken och,
 * för undersidor, undersidans namn ("Binderlab / Automater / Drift / Påfyllning"). Heter
 * underfliken som huvudfliken skrivs den en gång. Ren funktion, testas i crumbs.test.ts.
 */

import { activeSubTab, activeV2NavId, routeById, shellRoutes } from "@/components/shell/nav";

/** Undersidor med eget namn. Dynamiska delar ([id]) skrivs som `*`. */
const SUBPAGES: ReadonlyArray<readonly [pattern: string, label: string]> = [
  ["/installningar/anvandare", "Användare"],
  ["/installningar/kontroll", "Kontroll"],
  ["/installningar/widget", "Widget"],
  ["/automater/enhetsekonomi", "Enhetsekonomi"],
  ["/automater/*", "Automat"],
  ["/butiker/ny", "Ny butik"],
  ["/butiker/*", "Butik"],
  ["/datakallor/importer/*", "Import"],
  ["/drift/automat/*", "Automat"],
  ["/drift/besok", "Besök"],
  ["/drift/larm", "Notiser"],
  ["/drift/pafyllning", "Påfyllning"],
  ["/expansion/saljunderlag", "Säljunderlag"],
  ["/inkopspriser/ny-produkt", "Ny produkt"],
  ["/inkopspriser/kategorier", "Kategorier"],
  ["/vart-lager/inventering", "Inventering"],
  ["/pengar/utbetalningar/period", "Hitta period"],
  ["/inkorg/nytt", "Nytt ärende"],
  ["/inkorg/*", "Ärende"],
];

/** Sidor utanför menyn. */
const STANDALONE: Readonly<Record<string, string>> = {
  "/kom-igang": "Kom igång",
  "/sok": "Sök",
  "/veckan": "Veckan",
  "/plats": "Var är vi",
};

function matches(pattern: string, path: string): boolean {
  const a = pattern.split("/");
  const b = path.split("/");
  return a.length === b.length && a.every((part, i) => part === "*" || part === b[i]);
}

/** Undersidans namn, eller null för menyns egna sidor. */
export function subpageLabel(pathname: string): string | null {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  return SUBPAGES.find(([pattern]) => matches(pattern, path))?.[1] ?? null;
}

/** Hela raden: organisationen, huvudfliken, underfliken och undersidan. `view`: sidans ?vy=. */
export function crumbsFor(
  pathname: string | null,
  orgName: string | undefined,
  view?: string | null,
): string[] {
  const path = pathname ?? "/";
  const hit = activeSubTab(path, view);
  if (!hit) {
    const page = STANDALONE[path.replace(/\/+$/, "")] ?? "Binderlab";
    return [orgName, page].filter((c): c is string => !!c);
  }
  const main = hit.section.label;
  const tab = hit.tab.label === main ? null : hit.tab.label;
  // /automater/svinn är underfliken Svinn själv (vyn som sökväg), ingen undersida.
  const clean = path.length > 1 ? path.replace(/\/+$/, "") : path;
  const isView = hit.tab.view && clean === `${routeById(hit.tab.route).href}/${hit.tab.view}`;
  const sub = isView ? null : subpageLabel(path);
  return [orgName, main, tab, sub].filter((c): c is string => !!c);
}

/** Tillbaka-pilens mål: föräldersidans adress och namn. */
export type BackTarget = { href: string; label: string };

/**
 * Vart tillbaka-pilen leder när det inte finns någon historik i appen att backa i (sidan
 * öppnades direkt, från en länk eller efter omladdning). Null på flikarnas egna sidor
 * (`tabs`, bottenraden): där finns inget att backa till.
 *
 * Undersidor går upp en nivå till närmaste sida med namn (/automater/bl-001/styr →
 * /automater/bl-001, /drift/pafyllning → /drift). Sidor direkt under roten går till sin
 * flik i bottenraden, eller till Mer när fliken inte står där (Butiker, Pengar, Inställningar).
 */
export function backTargetFor(
  pathname: string | null,
  tabs: ReadonlyArray<{ id: string; href: string; label: string }>,
): BackTarget | null {
  const path = !pathname || pathname === "/" ? "/" : pathname.replace(/\/+$/, "") || "/";
  if (tabs.some((t) => t.href === path)) return null;
  // Besöksplanen hör till Rutt (som i bottenraden).
  if (path === "/drift/besok" || path.startsWith("/drift/besok/")) {
    const rutt = tabs.find((t) => t.id === "rutt");
    if (rutt) return { href: rutt.href, label: rutt.label };
  }
  const parts = path.split("/").filter(Boolean);
  for (let n = parts.length - 1; n >= 1; n--) {
    const parent = `/${parts.slice(0, n).join("/")}`;
    const route = shellRoutes.find((r) => r.href === parent);
    if (route) return { href: route.href, label: route.label };
    const label = subpageLabel(parent);
    if (label) return { href: parent, label };
  }
  const nav = activeV2NavId(path);
  const own = tabs.find((t) => t.id === nav);
  if (own) return { href: own.href, label: own.label };
  // Sidor utan egen flik (Kom igång, Veckan) går till Hem, resten nås från Mer.
  const fallback =
    nav === null ? tabs.find((t) => t.id === "hem") : tabs.find((t) => t.id === "mer");
  const target = fallback ?? tabs[0];
  return target && target.href !== path ? { href: target.href, label: target.label } : null;
}
