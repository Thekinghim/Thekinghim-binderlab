import type { Metadata } from "next";

import { isMine, personOptions, todoAssignee } from "@/analytics/team";
import type { SearchParamsInput } from "@/components/shell/period-state";
import { wallClockIn } from "@/components/shell/period-state";
import { Icon } from "@/components/ui/icon";
import { ButtonLink } from "@/components/v2/button";
import { Card, CardBody } from "@/components/v2/card";
import { Empty } from "@/components/v2/empty";
import { KeyValues } from "@/components/v2/key-values";
import { V2Page, headerDate } from "@/components/v2/shell/page";
import { SubNav } from "@/components/v2/sub-nav";
import { formatRelative, formatTime } from "@/lib/format";
import {
  isKnownStock,
  loadMasterData,
  loadStock,
  requireRoute,
  scopeFromSearchParams,
} from "@/server/data/core";
import { MineToggle } from "@/components/ui/mine-toggle";
import { loadTeamStateFor } from "@/server/data/team";
import { slotCapacitiesInRequest } from "@/server/data/core/loaders";
import { hasOwnStockRows, ownStockTotals } from "@/server/data/core/own-stock";
import { queryRefillSources } from "@/server/data/core/places";
import { loadRankedTodoState, loadStartklarFor, loadTodoVisitPlan } from "@/server/data/todos";
import { getActiveOrganization, requireUser, withUserDb } from "@/server/session";

import { Suggestions } from "@/app/(app)/assistent/_components/suggestions";
import { BokforingReady } from "@/app/(app)/ekonomi/_components/bokforing-ready";
import { monthText } from "@/app/(app)/ekonomi/_lib/view";
import { NewMachinesFound, loadNewMachinesSafe } from "@/app/(app)/_nya-automater/new-machines";
import { StartklarRow } from "@/app/(app)/_nya-automater/startklar-row";
import { AwishExpiry } from "@/app/(app)/_awish/awish-expiry";
import { loadAwishExpirySafe } from "@/server/awish/expiry-notice";
import { loadMissingSalesTodaySafe } from "@/server/awish/stock-gap-notice";
import {
  loadKioskLastContactSafe,
  loadKioskReviewCountSafe,
  loadKioskReviewRowsSafe,
} from "@/server/kiosk/review";
import { loadVndyToCountSafe } from "@/server/vndy/lane-settings";
import { loadVndyUnmatchedSafe } from "@/server/vndy/unmatched-notice";
import { loadTitlesWithoutImageSafe } from "@/server/titles/missing-image";
import { readyPackageFor } from "@/server/bokforing/stored";
import { loadAdvisorStateFor } from "@/server/assistant/advisor/service";

import "../drift/_components/ops.css";
import { TodoBoard } from "./_components/todo-board";
import { KioskReviewRows } from "./_components/kiosk-review-rows";
import { TitleImagesRow } from "./_components/title-images-row";
import { VndyCountRows } from "./_components/vndy-count-rows";
import { VndyProductsRow } from "./_components/vndy-products-row";
import { buildPage, extraTodos, suggestionsLine, vndyCountHref } from "./_lib/model";
import { loadDismissedFor } from "./_lib/service";

export const metadata: Metadata = { title: "Att göra" };

/**
 * Att göra: det som kräver åtgärd, räknat automatiskt ur order, lager, priser, rapporter,
 * avtal och larm (@/analytics/todos, samma punkter som menyns räknare), med påfyllningar
 * där slutsålt redan kostat intäkt först inom sin nivå (loadRankedTodoState).
 * Ingen manuell lista: punkter försvinner när orsaken är löst och kan bockas av.
 *
 * Ägare och admin ser alla regler. Påfyllaren ser bara lagerpunkter, utan belopp
 * (loadTodos tar bort dem på servern). Läsaren har ingen Att göra (requireRoute).
 */
export default async function TodoPage({
  searchParams,
}: {
  searchParams: Promise<SearchParamsInput>;
}) {
  const ctx = await requireRoute("att-gora");
  const sp = await searchParams;
  const [state, master, stock, user, organization] = await Promise.all([
    loadRankedTodoState(),
    loadMasterData(),
    loadStock(),
    requireUser(),
    getActiveOrganization(),
  ]);
  const now = new Date(ctx.now);
  // Besöksplanen (samma som Drift > Besök) läses bara när det finns något att fylla på.
  const visits = state.items.some((t) => t.kind === "refill") ? await loadTodoVisitPlan() : null;
  // Vem gör vad: uttrycklig tilldelning, annars automatens ansvariga, annars Båda.
  const teamState = await loadTeamStateFor(user, ctx.organization.id);
  const me = ctx.user.id;
  const assignees = new Map(
    state.items.map((t) => [
      t.key,
      todoAssignee(
        { key: t.key, machineIds: t.evidence.machineIds },
        teamState.assignments,
        teamState.responsibles,
      ).userId,
    ]),
  );
  const mine = readParam(sp, "mina") === "1";
  // "Mina / Alla" behövs bara när någon punkt är någon annans (annars är listorna lika).
  const othersHaveItems = state.items.some((t) => !isMine(assignees.get(t.key), me));
  const todos = mine ? state.items.filter((t) => isMine(assignees.get(t.key), me)) : state.items;
  // Avbockade punkter vars orsak finns kvar (RLS: påfyllaren bara lagerpunkter). En
  // avbockning vars orsak redan är löst döljer inget och visas inte.
  const dismissed = organization
    ? await loadDismissedFor(
        { user, organization },
        new Set(todos.map((t) => t.key)),
        now,
        new Set(state.dismissed.map((t) => t.key)),
      )
    : [];
  const wall = (d: Date) => wallClockIn(d, ctx.timeZone);
  // Rådgivarens förslag, bokföringen att ladda ner och nya automater (ägare och admin; tomt
  // för andra roller). Läses här en gång, så att rubriken räknar med raderna som visas.
  const viewer = organization ? { user, organization } : null;
  const [
    advisor,
    ready,
    newMachines,
    awishExpiry,
    startklar,
    missingSales,
    vndyUnmatched,
    titlesWithoutImage,
    vndyToCount,
    kioskReview,
    kioskReviewRows,
    kioskContact,
  ] = viewer
    ? await Promise.all([
        loadAdvisorStateFor(viewer, now),
        readyPackageFor(viewer).catch((error: unknown) => {
          console.error("[att-gora] Bokföringen kunde inte läsas:", error);
          return null;
        }),
        loadNewMachinesSafe(viewer),
        loadAwishExpirySafe(viewer, now),
        // Startklar: en ny automat har steg kvar (samma rad som menyns räknare och Hem).
        loadStartklarFor(viewer),
        // Köp som Awish saknar i dag, räknade från saldot (samma rad som räknaren och Hem).
        loadMissingSalesTodaySafe(viewer, now),
        // Vndy-varor utan titel i kopplade automaters fack (samma rad som räknaren och Hem).
        loadVndyUnmatchedSafe(viewer),
        // Aktiva titlar utan packbild (samma rad som räknaren och Hem).
        loadTitlesWithoutImageSafe(viewer),
        // Vndy-fack som behöver räknas (samma rader som räknaren och Hem).
        loadVndyToCountSafe(viewer),
        // Köp att granska i automater med Egen app (ägare och admin; samma rad som räknaren).
        loadKioskReviewCountSafe(viewer),
        loadKioskReviewRowsSafe(viewer),
        // Automater med Egen app: deras senaste kontakt står efter Awish-stämpeln i sidhuvudet.
        loadKioskLastContactSafe(viewer),
      ])
    : [null, null, null, null, null, 0, 0, [], [], 0, [], null];

  // Påfyllningsrutan räknar som Fyll på: fackens kapacitet och lagret automaten fylls på
  // från. Läses bara när det finns något att fylla på; fel ger rutan utan förslag.
  const hasRefills = todos.some((t) => t.kind === "refill");
  const [capacities, sources] =
    hasRefills && viewer
      ? await Promise.all([
          slotCapacitiesInRequest(viewer, now).catch(() => []),
          withUserDb((tx) => queryRefillSources(tx, ctx.organization.id)).catch(() => null),
        ])
      : [[], null];

  // Vårt lager: summan av alla egna lager per titel.
  const warehouse = hasOwnStockRows(stock.rows)
    ? new Map(ownStockTotals(stock.rows).map((r) => [r.titleId, r.onHand]))
    : null;

  const extras = extraTodos({
    bokforingMonth: ready ? monthText(ready.month) : null,
    newMachines: newMachines?.machines.length ?? 0,
    awishExpiry,
    startklar,
    missingSales,
    vndyUnmatched,
    titlesWithoutImage,
    vndyToCount,
    kioskReview,
  });

  const view = buildPage({
    todos,
    role: ctx.role,
    economy: ctx.canSeeEconomy,
    titles: master.titles,
    machines: master.machines,
    machineStock: stock.machineStock,
    warehouse,
    capacities,
    sources,
    unknownStockMachineIds: [
      ...new Set(
        stock.rows
          .filter((r) => r.locationKind === "machine" && r.machineId !== null && !isKnownStock(r))
          .map((r) => r.machineId as string),
      ),
    ],
    scope: scopeFromSearchParams(sp),
    today: ctx.today,
    visitPlan: visits?.plan ?? null,
    ...(visits ? { places: visits.places } : {}),
    computedAt: formatTime(wall(now)),
    assignees,
    extras,
    dismissed: dismissed.map((d) => ({
      key: d.key,
      title: d.title,
      when: formatRelative(wall(new Date(d.dismissedAt)), wall(now)),
      by: d.dismissedBy,
    })),
  });

  return (
    <V2Page
      title="Att göra"
      date={headerDate(now, ctx.timeZone)}
      {...(kioskContact ? { contact: { at: kioskContact, also: true } } : {})}
      sub={
        <>
          <b id="att-gora-rubrik">{view.header.title}</b>
          {view.header.aside ? <span>{view.header.aside}</span> : null}
          {/* Telefon: "Först: …" döljs (första raden säger samma sak). */}
          {view.header.description ? (
            <span className="max-[900px]:hidden">{view.header.description}</span>
          ) : null}
        </>
      }
    >
      <SubNav />
      <div className="v2-cols">
        <div className="v2-stack">
          {mine || othersHaveItems ? (
            <div className="ops-bar">
              <MineToggle
                mine={mine}
                hrefMine={withMine(sp, true)}
                hrefAll={withMine(sp, false)}
                label="Vems punkter"
              />
            </div>
          ) : null}
          <AwishExpiry notice={awishExpiry} className="mb-0 max-md:mb-0" />
          {viewer ? <NewMachinesFound viewer={viewer} preloaded={newMachines} /> : null}
          <VndyProductsRow title={extras.find((e) => e.key === "vndy-products")?.title ?? null} />
          <KioskReviewRows
            total={Math.max(kioskReview, kioskReviewRows.length)}
            rows={kioskReviewRows.map((r) => ({
              id: r.id,
              machineCode: r.machineCode,
              machineName: r.machineName,
              reference: r.reference,
              when: formatRelative(wall(new Date(r.finishedAt)), wall(now)),
              paidOre: r.paidOre,
              deliveredOre: r.deliveredOre,
              refundOre: r.refundOre,
              items: r.items,
              fault: r.fault,
            }))}
          />
          <VndyCountRows rows={extras.filter((e) => vndyCountHref(e.key) !== null)} />
          <StartklarRow todo={startklar} />
          <TitleImagesRow title={extras.find((e) => e.key === "title-images")?.title ?? null} />
          {viewer ? <BokforingReady viewer={viewer} preloaded={ready} /> : null}
          {view.total === 0 ? (
            <Card>
              <Empty
                title={
                  view.unknownStock > 0
                    ? "Räkna in lagret först."
                    : view.hiddenByScope > 0
                      ? "Inget för filtret."
                      : "Allt klart."
                }
                action={
                  <ButtonLink href="/lager" touch>
                    {view.unknownStock > 0 ? "Räkna in lagret" : "Visa lagret"}
                  </ButtonLink>
                }
              />
            </Card>
          ) : null}
          <TodoBoard
            groups={view.groups}
            dismissed={view.dismissed}
            canDismiss
            people={personOptions(me, teamState.team)}
          />
        </div>

        <div className="v2-stack">
          {view.header.meta.length > 0 ? (
            <Card title="Läget">
              <CardBody>
                <KeyValues
                  items={view.header.meta.map((m) => ({ label: m.label, value: m.value }))}
                />
              </CardBody>
            </Card>
          ) : null}
          {/* AI-förslagen hopfällda till en rad: det som brådskar står först. */}
          {advisor && advisor.suggestions.length > 0 ? (
            <Card title="Förslag">
              <details className="group/ai" data-ai-suggestions>
                <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 px-[18px] py-3 text-v2-sm text-v2-ink max-[900px]:px-4 [&::-webkit-details-marker]:hidden">
                  <span>{suggestionsLine(advisor.suggestions)}</span>
                  <Icon
                    name="chevronRight"
                    size={12}
                    className="shrink-0 text-v2-mute transition-transform duration-150 group-open/ai:rotate-90"
                  />
                </summary>
                {/* Telefonen: kortets knappar får 44 px tryckyta. */}
                <div className="border-t border-v2-line2 px-[18px] pt-3 pb-4 max-[900px]:px-4 max-md:[&_a]:min-h-11 max-md:[&_button]:min-h-11">
                  <Suggestions items={advisor.suggestions} manualLeft={null} canGenerate={false} />
                </div>
              </details>
            </Card>
          ) : null}
        </div>
      </div>
    </V2Page>
  );
}

function readParam(sp: SearchParamsInput, name: string): string | null {
  if ("get" in sp && typeof sp.get === "function") return sp.get(name);
  const v = (sp as Record<string, string | string[] | undefined>)[name];
  return Array.isArray(v) ? (v[0] ?? null) : (v ?? null);
}

/** Samma adress med eller utan ?mina=1 (filtret ?butik/?automat behålls). */
function withMine(sp: SearchParamsInput, mine: boolean): string {
  const q = new URLSearchParams();
  const entries: [string, string][] =
    sp instanceof URLSearchParams
      ? [...sp.entries()]
      : "get" in sp && typeof sp.get === "function"
        ? []
        : Object.entries(sp as Record<string, string | string[] | undefined>).flatMap(([k, v]) =>
            v === undefined
              ? []
              : (Array.isArray(v) ? v : [v]).map((x): [string, string] => [k, x]),
          );
  for (const [k, v] of entries) if (k !== "mina") q.append(k, v);
  if (mine) q.set("mina", "1");
  const s = q.toString();
  return `/att-gora${s ? `?${s}` : ""}`;
}
