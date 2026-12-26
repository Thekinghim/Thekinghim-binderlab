import type { Metadata } from "next";
import Link from "next/link";
import { Suspense, type ReactNode } from "react";
import { notFound, redirect } from "next/navigation";

import { carriedQuery, parseIsoDate, wallClockIn } from "@/components/shell/period-state";
import { StoreShareToggle } from "@/components/shell/store-share-toggle";
import { requestStoreShareView } from "@/server/data/core";
import { StatusTag } from "@/components/ui/status-tag";
import { ButtonLink } from "@/components/v2/button";
import { Empty } from "@/components/v2/empty";
import { LazyMount } from "@/components/v2/lazy-mount";
import { Notice } from "@/components/v2/notice";
import { V2Page } from "@/components/v2/shell/page";
import { SubNav } from "@/components/v2/sub-nav";
import {
  formatDate,
  formatDateTime,
  formatDecimal,
  formatInt,
  formatPercent,
  formatSek,
  MISSING,
  NBSP,
} from "@/lib/format";

import { RevenueChart, SalesHeatmap, TitleBars } from "../_components/charts";
import { BestAssortment } from "../_components/best-assortment";
import { PlacementsTable, RecentOrdersTable, StockTable } from "../_components/detail-tables";
import { MachineKpis } from "../_components/kpis";
import { personOptions } from "@/analytics/team";
import { loadTeamStateFor } from "@/server/data/team";

import { PersonPicker } from "../../_team/person-picker";
import { MachineActions } from "../_components/machine-dialogs";
import { RefillSourcePicker } from "../_components/refill-source";
import { UnpricedNote } from "../_components/unpriced-note";
import { pickTab, ViewTabs } from "../_components/view-tabs";
import {
  isMachineId,
  loadMachineDetail,
  resolveMachineCode,
  type MachineDetailData,
} from "../_lib/data";
import { dayText, hourRange, sentence, unitEconomicsKpis } from "../_lib/model";
import { refillByText, stockAsideText } from "../_lib/refill-text";
import { currentViewer } from "../_lib/session";
import { loadMachineScreens, type MachineScreen } from "../_lib/v2-data";
import { MachineHero, type HeroRefill } from "./hero";
import { CameraCard } from "./_components/camera-card";
import { StaffAccessCard } from "./_components/staff-access-card";
import { VndyLanesCard } from "./_components/vndy-lanes-card";
import { StyrLink } from "./styr/_components/styr-link";
import { KioskLink } from "./styrning/_components/kiosk-link";
import { withUserDbFor } from "@/server/access";
import { queryRefillSources } from "@/server/data/core/places";
import { loadMachineReadinessSafe } from "@/server/onboarding/machine-ready-load";

import "../../drift/_components/ops.css";

/**
 * Sidans server actions (fack-actions.ts): "Skicka till Vndy" för ett pris har en egen
 * tidsgräns på 45 s (PRICE_SEND_BUDGET_MS, src/server/vndy/price-set.ts) och läser facken
 * efteråt. 90 s räcker för det, så att loggen alltid avslutas och lånet släpps.
 */
export const maxDuration = 90;

const TABS = [
  { value: "forsaljning", label: "Försäljning" },
  { value: "lager", label: "Lager" },
  { value: "order", label: "Order" },
  { value: "ekonomi", label: "Placering och ekonomi" },
] as const;

type Params = Promise<{ automat: string }>;
type SearchParams = Promise<Record<string, string | string[] | undefined>>;

const WEEKDAYS_LONG = [
  "måndagar",
  "tisdagar",
  "onsdagar",
  "torsdagar",
  "fredagar",
  "lördagar",
  "söndagar",
];

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const slug = decodeURIComponent((await params).automat);
  return { title: isMachineId(slug) ? "Automat" : slug.toUpperCase() };
}

/** Titlarna att fylla på vid nästa besök: "nu" före "snart", minst kvar först. */
function refillTitles(
  stock: MachineDetailData["stock"],
  screen: MachineScreen | null,
): HeroRefill[] {
  const cap = new Map(screen?.slots.map((s) => [s.titleId, s.capacity]) ?? []);
  return stock
    .filter((l) => l.level !== null)
    .sort(
      (a, b) =>
        (a.level === "now" ? 0 : 1) - (b.level === "now" ? 0 : 1) ||
        a.onHand - b.onHand ||
        a.name.localeCompare(b.name, "sv"),
    )
    .map((l) => ({
      titleId: l.titleId,
      name: l.name,
      onHand: Math.max(0, l.onHand),
      capacity: cap.get(l.titleId) ?? null,
      ...(l.unregistered ? { unregistered: l.unregistered } : {}),
    }));
}

function capitalFirst(text: string): string {
  return text.charAt(0).toLocaleUpperCase("sv-SE") + text.slice(1);
}

function first(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

/**
 * En automat: intäkt och vinst för perioden, försäljning per dag, bästa titlar, köp per
 * veckodag och timme, lager, senaste order, placeringar och enhetsekonomi. Ägare och
 * admin redigerar, flyttar och avvecklar. Länkar från Att göra använder automatens id
 * och ?fran=&till=; de skickas vidare till kanonisk adress (koden) och skalets period.
 */
export default async function MachinePage({
  params,
  searchParams,
}: {
  params: Params;
  searchParams: SearchParams;
}) {
  const { automat } = await params;
  const sp = await searchParams;
  // Länkar från Att göra m.fl.: /automater/<id>?fran=&till=. En enda omdirigering till
  // kanonisk adress (koden) med skalets period.
  const slug = decodeURIComponent(automat);
  const fran = first(sp.fran);
  const legacyPeriod = Boolean(fran && !first(sp.from) && parseIsoDate(fran));
  if (isMachineId(slug) || legacyPeriod) {
    const code = await resolveMachineCode(slug);
    if (!code) notFound();
    const q = new URLSearchParams(carriedQuery(sp).replace(/^\?/, ""));
    if (legacyPeriod && fran) {
      q.set("period", "eget");
      q.set("from", fran);
      const till = first(sp.till);
      if (till && parseIsoDate(till)) q.set("to", till);
    }
    const query = q.toString();
    redirect(`/automater/${encodeURIComponent(code.toLowerCase())}${query ? `?${query}` : ""}`);
  }

  const [data, shareToggle] = await Promise.all([
    loadMachineDetail(automat, sp),
    requestStoreShareView(),
  ]);
  if (!data) notFound();

  const { ctx, machine, period, headline, status, store } = data;
  const days = `${formatInt(period.span.days)}${NBSP}d`;
  const comparison = period.comparisonLabel ? `Jämfört med ${period.comparisonLabel}` : undefined;
  const today = parseIsoDate(ctx.today) ?? new Date();
  const listHref = `/automater${data.query}`;
  const tab = pickTab(TABS, sp.vy);
  const sessionUser = { userId: ctx.user.id, email: ctx.user.email };
  const [team, readiness, screens] = await Promise.all([
    loadTeamStateFor(sessionUser, ctx.organization.id),
    // Startklar: vad som är kvar innan automaten är helt inlagd (tom lista när allt är klart).
    loadMachineReadinessSafe(sessionUser, ctx.organization.id),
    // Bilden: bara den här automatens fack.
    loadMachineScreens(ctx.organization.id, machine.id),
  ]);
  const responsible = team.responsibles.get(machine.id) ?? null;
  const screen = screens.get(machine.id) ?? null;
  const refill = refillTitles(data.stock, screen);
  const ready = readiness.find((r) => r.machineId === machine.id && !r.complete) ?? null;
  // Länken "Välj butik" i Startklar (?gor=placera) öppnar rutan direkt.
  const openPlace = first(sp.gor) === "placera" && store === null;
  // "Placera automat" på en ny butik (Butiker → På väg in) skickar med butiken: den är vald.
  const placeStore = openPlace ? first(sp.butik) : undefined;
  // Fyll på är det man oftast gör vid automaten: sidans första knapp (samma roller som Fyll på).
  const canFill = ctx.role === "owner" || ctx.role === "admin" || ctx.role === "refiller";
  const fillHref = `/fyll-pa/${machine.id}?fran=automater`;

  return (
    <V2Page
      title={machine.code}
      date={machine.name}
      period
      sub={
        <>
          <b>{headline.title}</b>
          {headline.aside ? <span>{headline.aside}</span> : null}
          {status.reason && status.status !== "ok" ? (
            // På automatens egen sida behövs inte "… i Automat 1" efter skälet.
            <span>
              {status.reason.replace(` i ${machine.name}`, "").replace(` i ${machine.code}`, "")}
            </span>
          ) : null}
        </>
      }
      tools={
        ctx.canEdit || canFill ? (
          <span className="flex items-center gap-2 max-[900px]:hidden">
            {ctx.canEdit ? (
              <ButtonLink href={`/fyll-pa/${machine.id}/qr`}>QR för egen påfyllning</ButtonLink>
            ) : null}
            {canFill ? (
              <ButtonLink href={fillHref} variant="act" prefetch={false}>
                Fyll på
              </ButtonLink>
            ) : null}
          </span>
        ) : undefined
      }
    >
      <SubNav />
      <div className="v2-stack">
        <nav aria-label="Brödsmulor" className="ops-bar">
          {/* Telefon: tillbaka-pilen före rubriken (V2Back) gör samma sak. */}
          <Link href={listHref} className="ops-link text-v2-mute max-[900px]:hidden">
            <span aria-hidden className="mr-1">
              ←
            </span>
            Alla automater
          </Link>
          {canFill ? (
            // Telefon: Fyll på först och störst, på en egen rad (datorn har den i sidhuvudet).
            <div className="acts w-full min-[901px]:hidden">
              <ButtonLink href={fillHref} variant="act" touch prefetch={false} className="flex-1">
                Fyll på
              </ButtonLink>
            </div>
          ) : null}
          {ctx.canEdit ? (
            <div className="acts">
              <ButtonLink href={`/fyll-pa/${machine.id}/qr`} touch className="min-[901px]:hidden">
                QR för egen påfyllning
              </ButtonLink>
              {ctx.role === "owner" || ctx.role === "admin" ? (
                <Suspense fallback={null}>
                  <StyrLink
                    orgId={ctx.organization.id}
                    machineId={machine.id}
                    code={machine.code}
                  />
                  <KioskLink
                    orgId={ctx.organization.id}
                    machineId={machine.id}
                    code={machine.code}
                  />
                </Suspense>
              ) : null}
              {data.editable.cameraUrl ? (
                <a
                  href={data.editable.cameraUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="v2-btn touch"
                  data-testid="camera-link"
                >
                  Se kameran<span className="sr-only"> (öppnas i en ny flik)</span>
                </a>
              ) : null}
              <MachineActions
                // Ny nyckel när länken "Välj butik" trycks på samma sida: rutan öppnas då.
                key={openPlace ? `placera-${placeStore ?? ""}` : "vanlig"}
                machine={data.editable}
                stores={data.stores}
                today={ctx.today}
                storeName={store?.name ?? null}
                openMove={openPlace}
                openMoveStore={placeStore}
              />
            </div>
          ) : null}
          {ctx.role === "viewer" ? (
            // Läsaren ser Styrning (utan knappar) för en automat med Egen app.
            <div className="acts">
              <Suspense fallback={null}>
                <KioskLink orgId={ctx.organization.id} machineId={machine.id} code={machine.code} />
              </Suspense>
            </div>
          ) : null}
        </nav>

        <MachineHero
          code={machine.code}
          name={machine.name}
          city={screen?.city ?? null}
          storeName={store?.name ?? null}
          screen={screen}
          kpis={data.kpis}
          pendingToday={period.pendingToday}
          days={days}
          refill={refill}
          ready={ready}
          canEdit={ctx.canEdit}
          now={ctx.now}
          timeZone={ctx.timeZone}
          facts={
            <dl className="flex flex-wrap items-center gap-x-8 gap-y-2 text-v2-sm">
              <div className="flex items-center gap-2">
                <dt className="text-v2-mute">Ansvarig</dt>
                <dd>
                  <PersonPicker
                    target={{ kind: "machine", machineId: machine.id }}
                    value={responsible ?? ""}
                    options={personOptions(ctx.user.id, team.team, responsible)}
                    label="Ansvarig"
                    hideLabel
                    editable={ctx.canEdit}
                  />
                </dd>
              </div>
              <div className="flex items-center gap-2">
                <dt className="text-v2-mute">{machine.activeTo ? "Sista dag" : "Driftstart"}</dt>
                <dd>
                  {machine.activeTo
                    ? dayText(machine.activeTo, ctx.today)
                    : data.startedOn
                      ? dayText(data.startedOn, ctx.today)
                      : MISSING}
                </dd>
              </div>
              {status.status !== "ok" ? (
                <div className="flex items-center gap-2">
                  <dt className="sr-only">Status</dt>
                  <dd>
                    <StatusTag status={status.status}>{status.label}</StatusTag>
                  </dd>
                </div>
              ) : null}
            </dl>
          }
        />

        {ctx.canEdit ? (
          <Suspense fallback={null}>
            <CameraCard
              viewer={{ user: sessionUser, organization: { ...ctx.organization, role: ctx.role } }}
              machineId={machine.id}
              hasLink={data.editable.cameraUrl !== null}
            />
          </Suspense>
        ) : null}

        {ctx.canEdit ? (
          <Suspense fallback={null}>
            <StaffAccessCard
              user={sessionUser}
              orgId={ctx.organization.id}
              machineId={machine.id}
            />
          </Suspense>
        ) : null}

        {/* Resten av nyckeltalen (marginal, order, snittorder, butikernas andel): intäkt och
            vinst står i överdelen. */}
        {period.pendingToday ? null : (
          <div className="v2-stack">
            <MachineKpis
              items={data.kpis.filter((k) => k.id !== "revenue" && k.id !== "profit")}
              label={`Fler nyckeltal · ${days}`}
              comparison={comparison}
            />
            <div className="ops-bar">
              {data.unpriced ? (
                <UnpricedNote unpriced={data.unpriced} canEdit={ctx.canEdit} />
              ) : (
                <span />
              )}
              {/* Vår vinst före butikernas andel; med knappen efter butikens andel. */}
              <Suspense fallback={null}>
                <StoreShareToggle on={shareToggle} />
              </Suspense>
            </div>
          </div>
        )}

        <ViewTabs
          tabs={TABS}
          value={tab}
          basePath={`/automater/${encodeURIComponent(machine.code.toLowerCase())}`}
          query={data.query}
          label="Visa"
        />

        <div key={tab} className="v2-stack">
          {tab === "forsaljning" ? (
            <>
              <SalesSection data={data} days={days} today={today} />
              {/* Bästa sortiment: vad som säljer här och vad som bör bytas ut. */}
              {period.pendingToday ? null : (
                <Suspense fallback={null}>
                  <BestAssortment machineId={machine.id} code={machine.code} searchParams={sp} />
                </Suspense>
              )}
              <TitlesAndHours data={data} days={days} />
            </>
          ) : null}
          {tab === "lager" ? (
            <>
              <StockSection data={data} />
              {/* Vndy: kapacitet, räknestatus och historik per fack. */}
              <Suspense fallback={null}>
                <VndyLanesCard
                  user={sessionUser}
                  orgId={ctx.organization.id}
                  machineId={machine.id}
                  timeZone={ctx.timeZone}
                  now={ctx.now}
                />
              </Suspense>
            </>
          ) : null}
          {tab === "order" ? <OrdersSection data={data} /> : null}
          {tab === "ekonomi" ? (
            <>
              <PlacementSection data={data} />
              <UnitEconomicsSection data={data} />
            </>
          ) : null}
        </div>
      </div>
    </V2Page>
  );
}

/**
 * Ett avsnitt som V2-kort: kortrubrik (vad det är) med mått till höger, sedan meningen med
 * talet (h2-raden på de gamla sidorna) och innehållet.
 */
function Block({
  id,
  label,
  meta,
  title,
  aside,
  actions,
  children,
  flush = false,
}: {
  id: string;
  label: string;
  meta?: ReactNode;
  title: ReactNode;
  aside?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  /** Innehållet går kant i kant (tabeller). */
  flush?: boolean;
}) {
  return (
    <section aria-labelledby={id} className="v2-card">
      <div className="v2-card-hd">
        <h2>{label}</h2>
        {actions ?? (meta ? <span className="tnum text-v2-xs text-v2-mute">{meta}</span> : null)}
      </div>
      <div className="flex flex-col gap-1 px-[18px] pt-3.5 max-[900px]:px-4">
        <h3 id={id} className="text-v2-lg font-[650] text-balance text-v2-ink">
          {title}
        </h3>
        {aside ? <p className="ops-p">{aside}</p> : null}
      </div>
      {children ? (
        <div
          className={
            flush ? "mt-3 border-t border-v2-line2" : "px-[18px] pt-3 pb-4 max-[900px]:px-4"
          }
        >
          {children}
        </div>
      ) : (
        <div className="pb-4" />
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Sektioner
// ---------------------------------------------------------------------------

function SalesSection({
  data,
  days,
  today,
}: {
  data: MachineDetailData;
  days: string;
  today: Date;
}) {
  const daily = data.daily;
  const total = daily.reduce((s, d) => s + d.value, 0);
  const mean = daily.length > 0 ? total / daily.length : 0;
  const peak = daily.reduce<(typeof daily)[number] | null>(
    (b, d) => (b === null || d.value > b.value ? d : b),
    null,
  );
  const peakDate = peak ? parseIsoDate(peak.date) : null;
  return (
    <Block
      id="forsaljning"
      label="Försäljning per dag"
      meta={`Intäkt · ${days}`}
      title={
        total > 0 && peak && peakDate
          ? `Snitt ${formatSek(mean)} per dag.`
          : "Ingen försäljning i perioden."
      }
      aside={
        total > 0 && peak && peakDate
          ? sentence(
              `Topp ${formatDate(peakDate, { year: "auto", now: today })} med ${formatSek(peak.value)}`,
            )
          : undefined
      }
    >
      {total > 0 ? (
        <RevenueChart
          code={data.machine.code}
          daily={daily}
          compare={data.dailyCompare}
          compareName={data.period.comparisonLabel ? "Perioden innan" : undefined}
        />
      ) : (
        <Empty title={sentence(`Inga order i ${data.machine.code} ${data.period.rangeLabel}`)}>
          Välj en längre period.
        </Empty>
      )}
    </Block>
  );
}

function TitlesAndHours({ data, days }: { data: MachineDetailData; days: string }) {
  const titles = data.titles;
  const top = titles[0];
  const heat = data.heatmap;
  const peak = heat.peak;
  return (
    <Block
      id="vad-som-saljer"
      label="Titlar och tider"
      meta={days}
      title={top ? sentence(`${top.name} säljer mest`) : "Inga titlar sålda i perioden."}
      aside={
        top
          ? sentence(
              `${formatPercent(top.share, 0)} av intäkten, ${formatInt(top.orders)}${NBSP}pack${
                titles.length > 1
                  ? ` av ${formatInt(titles.reduce((n, t) => n + t.orders, 0))}`
                  : ""
              }`,
            )
          : undefined
      }
    >
      {top ? (
        <div className="grid grid-cols-1 gap-x-8 gap-y-8 lg:grid-cols-12">
          <div className="flex min-w-0 flex-col gap-3 lg:col-span-5">
            <p className="flex items-baseline justify-between gap-3 border-t border-v2-line2 pt-3">
              <span className="text-v2-sm font-[650] text-v2-ink">Bästa titlar</span>
              <span className="tnum text-v2-xs text-v2-mute">{`${formatInt(titles.length)} ${titles.length === 1 ? "titel" : "titlar"}`}</span>
            </p>
            {/* Ritas först när kortet närmar sig skärmen (telefonen öppnar sidan snabbare). */}
            <LazyMount minHeight={Math.min(titles.length, 10) * 36} label="Bästa titlar">
              <TitleBars titles={titles} />
            </LazyMount>
          </div>
          <div className="flex min-w-0 flex-col gap-3 lg:col-span-7">
            <p className="flex flex-wrap items-baseline justify-between gap-x-3 border-t border-v2-line2 pt-3">
              <span className="text-v2-sm font-[650] text-v2-ink">Köp per veckodag och timme</span>
              <span className="tnum text-v2-xs text-v2-mute">
                {peak
                  ? `${capitalize(WEEKDAYS_LONG[peak.weekday] ?? "")} ${hourRange(peak.hour)} toppar med ${formatInt(peak.count)}${NBSP}köp`
                  : `${formatInt(heat.total)}${NBSP}köp`}
              </span>
            </p>
            <LazyMount minHeight={240} label="Köp per veckodag och timme">
              <SalesHeatmap heat={heat} days={data.period.span.days} />
            </LazyMount>
          </div>
        </div>
      ) : (
        <Empty title={sentence(`Inga order i ${data.machine.code} ${data.period.rangeLabel}`)} />
      )}
    </Block>
  );
}

function capitalize(s: string): string {
  return s ? s[0]!.toUpperCase() + s.slice(1) : s;
}

/** Automatens "Fylls på från" (våra egna lager). */
async function RefillFrom({ data }: { data: MachineDetailData }) {
  const viewer = await currentViewer();
  const sources = await withUserDbFor(viewer.user, (tx) =>
    queryRefillSources(tx, viewer.organization.id),
  );
  if (sources.places.length === 0) return null;
  return (
    <RefillSourcePicker
      machineId={data.machine.id}
      machineLabel={data.machine.code}
      places={sources.places.map((p) => ({ id: p.id, name: p.name }))}
      current={sources.machineSource[data.machine.id] ?? null}
      defaultPlaceId={sources.defaultPlaceId}
      canEdit={data.ctx.role === "owner" || data.ctx.role === "admin"}
    />
  );
}

function StockSection({ data }: { data: MachineDetailData }) {
  const lines = data.stock;
  const now = lines.filter((l) => l.level === "now");
  const soon = lines.filter((l) => l.level === "soon");
  const packs = lines.reduce((n, l) => n + Math.max(0, l.onHand), 0);
  const known = lines.filter((l) => l.daysLeft !== null);
  const minDays = known.length > 0 ? Math.min(...known.map((l) => l.daysLeft ?? 0)) : null;
  const tz = data.ctx.timeZone;
  // Något ska fyllas på: rubriken är dagen ur besöksplanen (samma som Drift → Besök), och
  // antalet titlar står i den grå raden.
  const refillBy =
    data.refillBy && now.length + soon.length > 0
      ? refillByText(data.refillBy, data.ctx.today)
      : null;
  const count =
    now.length > 0
      ? `${formatInt(now.length)} ${now.length === 1 ? "titel" : "titlar"} behöver fyllas på nu.`
      : soon.length > 0
        ? `${formatInt(soon.length)} ${soon.length === 1 ? "titel" : "titlar"} behöver fyllas på snart.`
        : null;
  const title =
    refillBy ??
    count ??
    (minDays !== null
      ? `Lagret räcker minst ${formatInt(minDays)}${NBSP}${minDays === 1 ? "dag" : "dagar"}.`
      : packs > 0
        ? "Lagret räcker."
        : "Automaten är tom.");
  const aside = stockAsideText({
    packs,
    lastRefilledAt: data.lastRestockedAt,
    timeZone: tz,
    now: data.ctx.now,
  });
  return (
    <Block
      id="lager"
      label="Lager nu"
      title={title}
      aside={refillBy && count ? `${count} ${capitalFirst(aside)}` : aside}
      flush
    >
      <div className="px-[18px] py-3 empty:hidden max-[900px]:px-4">
        <RefillFrom data={data} />
      </div>
      {lines.length > 0 ? (
        <div className="px-[18px] pb-2 max-[900px]:px-4">
          <StockTable lines={lines} timeZone={tz} now={data.ctx.now} />
        </div>
      ) : (
        <Empty
          title={`Inget lager registrerat i ${data.machine.code}.`}
          action={
            <ButtonLink href="/lager" touch>
              Öppna Lager
            </ButtonLink>
          }
        />
      )}
    </Block>
  );
}

function OrdersSection({ data }: { data: MachineDetailData }) {
  const orders = data.recentOrders;
  const latest = orders[0];
  const tz = data.ctx.timeZone;
  return (
    <Block
      id="senaste-order"
      label="Senaste order"
      title={
        latest
          ? sentence(
              `Senaste ordern ${formatDateTime(wallClockIn(new Date(latest.orderedAt), tz), {
                now: wallClockIn(new Date(data.ctx.now), tz),
              })}`,
            )
          : "Inga order ännu."
      }
      aside={
        latest
          ? sentence(`${latest.titleName} för ${formatSek(latest.amountOre / 100)}`)
          : undefined
      }
      flush
    >
      {orders.length > 0 ? (
        <div className="px-[18px] pt-2 pb-2 max-[900px]:px-4">
          <RecentOrdersTable orders={orders} timeZone={tz} now={data.ctx.now} />
        </div>
      ) : (
        <Empty
          title={`Inga order är kopplade till ${data.machine.code}.`}
          action={
            <ButtonLink href="/datakallor" touch>
              Öppna Datakällor
            </ButtonLink>
          }
        />
      )}
    </Block>
  );
}

function PlacementSection({ data }: { data: MachineDetailData }) {
  const placements = data.placements;
  const store = data.store;
  const stores = new Set(placements.map((p) => p.storeId)).size;
  return (
    <Block
      id="placering"
      label="Placering"
      title={
        store
          ? sentence(`Står i ${store.name} sedan ${dayText(store.since, data.ctx.today)}`)
          : "Står inte i någon butik."
      }
      aside={
        [
          placements.length > 0
            ? `${formatInt(placements.length)} ${placements.length === 1 ? "placering" : "placeringar"} i ${formatInt(stores)} ${stores === 1 ? "butik" : "butiker"}.`
            : null,
          data.machine.serial ? `Serienummer ${data.machine.serial}.` : null,
        ]
          .filter(Boolean)
          .join(" ") || undefined
      }
      flush
    >
      {placements.length > 0 ? (
        <div className="px-[18px] pt-2 pb-2 max-[900px]:px-4">
          <PlacementsTable placements={placements} now={data.ctx.now} />
        </div>
      ) : (
        <Empty title={`${data.machine.code} har aldrig stått i någon butik.`} />
      )}
    </Block>
  );
}

function UnitEconomicsSection({ data }: { data: MachineDetailData }) {
  const u = data.unitEconomics;
  const q = new URLSearchParams(data.query.replace(/^\?/, ""));
  q.set("automat", data.machine.id);
  const href = `/automater/enhetsekonomi?${q.toString()}`;
  return (
    <div id="enhetsekonomi-sektion">
      <Block
        id="enhetsekonomi"
        label="Enhetsekonomi"
        title={
          u
            ? u.paybackMonths === null
              ? "Automaten har inte gått med vinst ännu."
              : `Återbetalningstid ${formatDecimal(u.paybackMonths)}${NBSP}månader.`
            : "Investeringen är inte registrerad."
        }
        aside={
          u && u.profitPerMonthOre !== null
            ? `Vinst ${formatSek(u.profitPerMonthOre / 100)} per månad, ${data.storeShareDeducted ? "efter" : "före"} butikernas del.`
            : undefined
        }
        actions={
          <Link href={href} className="lk">
            Jämför <span aria-hidden="true">→</span>
          </Link>
        }
      >
        {u ? (
          <div className="flex flex-col gap-3">
            <MachineKpis
              items={unitEconomicsKpis(u)}
              label="Enhetsekonomi · till periodens slut"
              headingLevel={3}
            />
            <p className="text-v2-xs text-v2-mute">
              Vinst/mån på {formatInt(u.activeDays)}
              {NBSP}d i butik · avskrivning {formatSek(u.monthlyDepreciationOre / 100)}/mån
            </p>
          </div>
        ) : (
          <Notice
            tone="info"
            title={`Inköp och installation av ${data.machine.code} saknas.`}
            action={
              data.ctx.canEdit ? (
                <ButtonLink href={href} size="sm" touch>
                  Registrera investering
                </ButtonLink>
              ) : undefined
            }
          />
        )}
      </Block>
    </div>
  );
}
