import { ConfigMissing } from "@/components/ui/config-missing";
import { getConfigStatus } from "@/server/config-status";
import type { Viewport } from "next";
import { headers } from "next/headers";
import type { ReactNode } from "react";
import type { ShellMachine, ShellStore } from "@/components/shell/period-bar";
import { ownerChoices } from "@/components/shell/owner-filter";
import { routeById } from "@/components/shell/nav";
import { getCookieLocale, getRequestLocale } from "@/i18n/request";
import { formatInt } from "@/lib/format";
import { isPhoneRequest } from "@/lib/phone-hint";
import {
  isoDateToShellDate,
  loadDataStart,
  loadMachineCounts,
  loadMasterData,
  loadOptionalContext,
  loadSyncInfo,
} from "@/server/data/core";
import { redirectStoreUserToPortal } from "@/server/portal/session";
import { loadHemMenuCount, loadRouteMenuCount } from "./_hem/v2/menu-counts";
import { myInvitationsFlow } from "@/server/auth/flows";
import { requireUser } from "@/server/session";
import { AppUpdate } from "@/components/pwa/app-update";
import { liveBuildId } from "@/server/build-id";
import { AppFrameRoot } from "@/components/shell/frame-root";
import { StoreShareSync } from "@/components/shell/store-share-sync";

import { DailyBrief } from "./_hem/brief/lazy";
import { AppFrame } from "./app-frame";
import { NoOrganization } from "./no-organization";

/**
 * Layouten för de inloggade sidorna: skalet kring varje rutt i menyn.
 *
 * Kräver en session (requireUser skickar annars till /logga-in; proxyn är bara en
 * bekvämlighet). Rollen läses ur databasen och styr bara vad menyn visar; varje sida
 * kontrollerar själv behörigheten (requireRoute/requireContextRole i
 * src/server/data/core) och laddarna kontrollerar den igen innan de läser data.
 *
 * Allt läses via de gemensamma laddarna (withUserDb, RLS) och memoiseras per förfrågan,
 * så sidorna kan anropa samma laddare utan dubbla frågor.
 */
// Inloggade sidor läser sessionen per förfrågan och förrenderas aldrig vid bygget.
export const dynamic = "force-dynamic";

/** V2 är bara ljust: adressfältet och statusraden får V2:s bakgrund (--v2-bg). */
export const viewport: Viewport = { themeColor: "#f1f1f1" };

export default async function AppLayout({ children }: { children: ReactNode }) {
  const config = getConfigStatus();
  if (!config.ok) return <ConfigMissing issues={config.issues} />;
  const user = await requireUser();
  // Allt skalet behöver läses parallellt (varje laddare är minst en rundresa till
  // databasen). Stamdata m.m. kräver en organisation: utan den avvisas de, och felet
  // fångas här eftersom layouten då visar NoOrganization i stället.
  const ctxP = loadOptionalContext();
  const shellP = Promise.all([
    loadMasterData(),
    loadSyncInfo(),
    loadDataStart(),
    loadMachineCounts(),
  ]);
  shellP.catch(() => {});
  const ctx = await ctxP;
  if (!ctx) {
    // En butiksanvändare (rollen store, fas 10) har ingen approll: till /portal.
    await redirectStoreUserToPortal();
    const invitations = await myInvitationsFlow(user).catch(() => []);
    // Språket: personens eget val, annars det ägaren valde på inbjudan, annars webbläsaren.
    const locale =
      (await getCookieLocale()) ??
      (invitations.some((i) => i.locale === "en") ? "en" : await getRequestLocale());
    return (
      <AppFrameRoot locale={locale} simple={null}>
        <NoOrganization email={user.email} invitations={invitations} />
      </AppFrameRoot>
    );
  }

  // Enkel vy: bara det nerskalade skalet (tre flikar, språk, Uppdatera appen, Logga ut).
  // Inget av det som hela skalet läser (filter, synk, räknare) behövs.
  if (ctx.viewMode === "simple") {
    const simpleBuildId = await liveBuildId();
    return (
      <AppFrameRoot locale={ctx.locale} simple={{ role: ctx.role, email: ctx.user.email }}>
        {/* "Ny version av appen finns" också i den enkla vyn (på personens språk). */}
        <AppUpdate buildId={simpleBuildId} />
        {children}
      </AppFrameRoot>
    );
  }

  // V2: räknaren vid Hem = Kräver åtgärd + Att göra (samma rader som Hem visar, byggplanen 2.1).
  const hasTodos = routeById("hem").roles.includes(ctx.role);
  // Räknaren i menyn väntas inte in: den skickas som ett löfte och strömmar in när
  // punkterna är räknade (Att göra läser order och lager och tar längst tid i skalet).
  const todoCount = hasTodos ? countTodos() : undefined;
  // Räknaren vid Rutt: stoppen i dagens rutt (samma laddare som Hem och Rutt, strömmar in).
  const routeCount = routeById("rutt").roles.includes(ctx.role) ? countRouteStops() : undefined;
  const [master, sync, dataStart, machineCounts] = await shellP;
  // När synkläget lästes: sidans ögonblicksbild (ShellSyncSnapshot) vinner när den är senare.
  const syncCheckedAt = new Date().toISOString();
  const buildId = await liveBuildId();
  const head = await headers();
  // Telefonen: ingen sidomeny i första svaret (v2.css döljer den ändå under 900 px).
  const phoneHint = isPhoneRequest(head.get("user-agent"), head.get("sec-ch-ua-mobile"));

  const stores: ShellStore[] = master.stores
    .filter((s) => !s.archived)
    .map((s) => ({ id: s.id, name: s.name }));
  // Butiksägare med flera butiker blir val i filtret (tom lista för påfyllare: RLS).
  const owners = ownerChoices(master.owners ?? [], master.stores);
  const machines: ShellMachine[] = master.machines
    .filter((m) => !m.archived)
    .map((m) => ({ id: m.id, name: m.name, code: m.code, storeId: m.storeId ?? undefined }));

  return (
    <AppFrameRoot locale={ctx.locale} simple={null}>
      {/* "Ny version av appen finns" (mobilen och appen på hemskärmen). */}
      <AppUpdate buildId={buildId} />
      <AppFrame
        role={ctx.role}
        user={{ name: ctx.user.displayName ?? ctx.user.email, email: ctx.user.email }}
        organizations={ctx.organizations.map((o) => {
          const n = machineCounts.get(o.id);
          return {
            id: o.id,
            name: o.name,
            detail:
              n === undefined ? undefined : `${formatInt(n)} ${n === 1 ? "automat" : "automater"}`,
          };
        })}
        activeOrganizationId={ctx.organization.id}
        vmbUserKey={ctx.canSeeEconomy ? ctx.user.id : null}
        timeZone={ctx.timeZone}
        phoneHint={phoneHint}
        todoCount={todoCount}
        routeCount={routeCount}
        syncedAt={sync?.fetchedAt ?? sync?.syncedAt ?? undefined}
        syncState={sync?.state}
        syncCheckedAt={syncCheckedAt}
        stores={stores}
        owners={owners}
        machines={machines}
        earliest={dataStart ? isoDateToShellDate(dataStart) : undefined}
      >
        {children}
      </AppFrame>
      {/* Vyknappen "Visa butikernas andel": kakan följer personens sparade val (alla enheter). */}
      <StoreShareSync saved={ctx.canSeeEconomy ? ctx.storeShareView : undefined} />
      {/* Dagens brief: rutan första gången appen öppnas varje dag (hämtas efter laddningen). */}
      <DailyBrief userKey={`${ctx.user.id}:${ctx.organization.id}`} timeZone={ctx.timeZone} />
    </AppFrameRoot>
  );
}

/**
 * Räknaren vid Hem: raderna i Kräver åtgärd + Att göra (_hem/v2/menu-counts.ts: samma tal som
 * Hem, utan ekonomin och ordningen som bara raderna behöver; en gång per förfrågan). Ett fel
 * får inte stoppa hela appen: då visas ingen räknare.
 */
async function countTodos(): Promise<number | undefined> {
  try {
    return await loadHemMenuCount();
  } catch (error) {
    console.error("[layout] Hems räknare kunde inte räknas:", error);
    return undefined;
  }
}

/** Räknaren vid Rutt: dagens stopp som inte är klara (samma stopp som Rutt). Fel: ingen räknare. */
async function countRouteStops(): Promise<number | undefined> {
  try {
    return await loadRouteMenuCount();
  } catch (error) {
    console.error("[layout] Ruttens räknare kunde inte räknas:", error);
    return undefined;
  }
}
