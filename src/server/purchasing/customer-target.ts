/**
 * Målandel för butikerna: håller pris mot kund i takt med priset i automaten och vårt
 * inköpspris (regeln i ./customer-target-plan.ts och @/domain/customer-price-target).
 *
 * Körs när inställningen är på:
 *  - efter varje läsning av facken från Awish (synken var femte minut, som systemet),
 *  - när ett inköpspris läggs till eller rättas på Inköpspriser (som användaren),
 *  - när priset ändras i appens "Ändra vara" (som användaren),
 *  - när ägaren trycker "Räkna om nu" eller slår på inställningen.
 *
 * Aldrig för demo-organisationen. En körning i taget per organisation (rådgivande lås i
 * transaktionen): två samtidiga körningar läser samma läge och den andra skriver inget.
 * Bara dagens prisperiod ändras (eller en ny läggs i dag, med samma inköpspris), så äldre
 * perioder och stängda månader rörs aldrig; databasens spärr (BL004) stoppar resten, och en
 * titel som stoppas hoppas över utan att de andra påverkas. Varje ändring loggas i audit_log
 * av triggern på purchase_prices, med anteckningen "Pris mot kund räknat automatiskt".
 *
 * Inget här når butikerna: tabellerna läses bara av ägare, admin och läsare.
 */

import "server-only";

import { sql } from "drizzle-orm";

import type { Db, Tx } from "@/db/client";
import {
  cardFeeBpOn,
  DEFAULT_TARGET_BP,
  MAX_TARGET_BP,
  MIN_TARGET_BP,
  parseCardFeeHistory,
  type IsoDate,
} from "@/domain";
import { requireRoleFor, withUserDbFor, type SessionUser } from "@/server/access";
import { businessToday } from "@/server/data/core/loaders";
import { pgErrorOf } from "@/server/errors";

import { planTargets, type TitleTarget, type TitleTargetInput } from "./customer-target-plan";

type Row = Record<string, unknown>;

async function query<T extends Row>(tx: Tx | Db, q: ReturnType<typeof sql>): Promise<T[]> {
  return Array.from(await tx.execute(q)) as T[];
}

const day = (v: unknown): IsoDate =>
  (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10)) as IsoDate;

/** Anteckningen på en prisperiod som appen lagt till. */
export const AUTO_NOTE = "Pris mot kund räknat automatiskt";

export interface TargetSetting {
  /** På (null i databasen = av). */
  readonly enabled: boolean;
  /** Målandelen i bp (3333 = en tredjedel). */
  readonly targetBp: number;
}

interface OrgState {
  readonly isDemo: boolean;
  readonly timezone: string;
  readonly setting: TargetSetting;
  readonly cardFeeBp: number;
}

async function orgState(tx: Tx | Db, orgId: string, today: IsoDate): Promise<OrgState | null> {
  const [r] = await query<{
    is_demo: boolean;
    timezone: string;
    enabled: boolean | null;
    target_bp: number | null;
    card_fee_bp: number | null;
    card_fee_history: unknown;
  }>(
    tx,
    sql`select o.is_demo, o.timezone, os.store_target_enabled as enabled,
               os.store_target_bp as target_bp, os.card_fee_bp, os.card_fee_history
        from public.organizations o
        left join public.organization_settings os on os.organization_id = o.id
        where o.id = ${orgId}::uuid`,
  );
  if (!r) return null;
  return {
    isDemo: r.is_demo === true,
    timezone: r.timezone,
    setting: {
      enabled: r.enabled === true,
      targetBp: r.target_bp ?? DEFAULT_TARGET_BP,
    },
    cardFeeBp: cardFeeBpOn(
      {
        cardFeeBp: Number(r.card_fee_bp ?? 0),
        cardFeeRates: parseCardFeeHistory(r.card_fee_history),
      },
      today,
    ),
  };
}

/** Underlaget per titel i dag (titlar i en automat eller i vårt lager, eller de angivna). */
async function loadInputs(
  tx: Tx | Db,
  orgId: string,
  today: IsoDate,
  onlyTitles: readonly string[] | null,
): Promise<TitleTargetInput[]> {
  const [titles, sale, stock, prices] = await Promise.all([
    query<{ id: string; name: string }>(
      tx,
      sql`select id, name from public.titles
          where organization_id = ${orgId}::uuid and archived_at is null`,
    ),
    query<{
      machine_id: string;
      title_id: string;
      price_ore: string | number;
      commission: unknown;
    }>(
      tx,
      sql`select msp.machine_id, msp.title_id, msp.price_ore,
                 (select case when a.commission_base = 'profit_after_costs'
                                   and not a.vmb_before_split
                                   and coalesce(a.commission_bp, 0) > 0
                              then a.commission_bp end
                  from public.machine_placements p
                  join public.store_agreements a
                    on a.organization_id = p.organization_id and a.store_id = p.store_id
                   and a.valid_from <= ${today}::date
                   and (a.valid_to is null or a.valid_to >= ${today}::date)
                  where p.organization_id = msp.organization_id and p.machine_id = msp.machine_id
                    and p.valid_from <= ${today}::date
                    and (p.valid_to is null or p.valid_to >= ${today}::date)
                  order by p.valid_from desc, a.valid_from desc
                  limit 1) as commission
          from public.machine_sale_prices msp
          join public.machines m on m.organization_id = msp.organization_id and m.id = msp.machine_id
          where msp.organization_id = ${orgId}::uuid and m.archived_at is null and not m.is_test
            and (m.active_to is null or m.active_to >= ${today}::date)`,
    ),
    query<{ title_id: string }>(
      tx,
      sql`select distinct sl.title_id
          from public.stock_levels sl
          join public.stock_locations loc
            on loc.organization_id = sl.organization_id and loc.id = sl.location_id
          where sl.organization_id = ${orgId}::uuid and loc.kind <> 'machine'
            and sl.quantity > 0`,
    ),
    query<{
      id: string;
      title_id: string;
      unit_cost_ore: string | number;
      customer_price_ore: string | number | null;
      valid_from: unknown;
    }>(
      tx,
      sql`select distinct on (title_id) id, title_id, unit_cost_ore, customer_price_ore,
                 valid_from::text as valid_from
          from public.purchase_prices
          where organization_id = ${orgId}::uuid and valid_from <= ${today}::date
          order by title_id, valid_from desc`,
    ),
  ]);
  const machinesOf = new Map<string, TitleTargetInput["machines"][number][]>();
  for (const r of sale) {
    const list = machinesOf.get(r.title_id) ?? [];
    list.push({
      machineId: r.machine_id,
      priceOre: Number(r.price_ore),
      commissionBp:
        r.commission === null || r.commission === undefined ? null : Number(r.commission),
    });
    machinesOf.set(r.title_id, list);
  }
  const inStock = new Set(stock.map((r) => r.title_id));
  const priceOf = new Map(prices.map((p) => [p.title_id, p]));
  const wanted = onlyTitles ? new Set(onlyTitles) : null;
  return titles
    .filter((t) => (wanted ? wanted.has(t.id) : machinesOf.has(t.id) || inStock.has(t.id)))
    .map((t) => {
      const p = priceOf.get(t.id);
      return {
        titleId: t.id,
        name: t.name,
        current: p
          ? {
              id: p.id,
              validFrom: day(p.valid_from),
              unitCostOre: Number(p.unit_cost_ore),
              customerPriceOre: p.customer_price_ore === null ? null : Number(p.customer_price_ore),
            }
          : null,
        machines: machinesOf.get(t.id) ?? [],
        inStock: inStock.has(t.id),
      };
    });
}

export interface TargetRunResult {
  /** false = inställningen är av, demo, eller organisationen finns inte: inget gjordes. */
  readonly ran: boolean;
  /** Titlar där pris mot kund ändrades i dag. */
  readonly changed: readonly {
    titleId: string;
    name: string;
    fromOre: number | null;
    toOre: number;
  }[];
  /** Titlar som inte kunde ändras (stängd månad eller annat fel). */
  readonly failed: readonly { titleId: string; name: string; message: string }[];
  /** Planen för alla titlar (för Inköpspriser och loggen). */
  readonly plan: readonly TitleTarget[];
}

const NOT_RUN: TargetRunResult = { ran: false, changed: [], failed: [], plan: [] };

/**
 * Räknar och skriver pris mot kund för organisationen i den givna transaktionen (som
 * användaren med RLS, eller som systemet). Gör inget när inställningen är av eller för demo.
 * `titleIds` = bara de titlarna (efter ett ändrat inköpspris eller pris); null = alla.
 */
export async function applyCustomerTargetsTx(
  tx: Tx,
  orgId: string,
  opts: { readonly now: Date; readonly titleIds?: readonly string[] | null },
): Promise<TargetRunResult> {
  // En körning i taget per organisation; nästa läser läget efter den förra.
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`binderlab:customer-target:${orgId}`}, 0))`,
  );
  const [tz] = await query<{ timezone: string }>(
    tx,
    sql`select timezone from public.organizations where id = ${orgId}::uuid`,
  );
  if (!tz) return NOT_RUN;
  const today = businessToday(opts.now, tz.timezone);
  const state = await orgState(tx, orgId, today);
  if (!state || state.isDemo || !state.setting.enabled) return NOT_RUN;
  const targetBp = state.setting.targetBp;
  if (targetBp < MIN_TARGET_BP || targetBp > MAX_TARGET_BP) return NOT_RUN;
  const inputs = await loadInputs(tx, orgId, today, opts.titleIds ?? null);
  const plan = planTargets(inputs, { targetBp, cardFeeBp: state.cardFeeBp }, today);
  const changed: { titleId: string; name: string; fromOre: number | null; toOre: number }[] = [];
  const failed: { titleId: string; name: string; message: string }[] = [];
  for (const t of plan) {
    if (t.action === "none" || t.targetOre === null || t.priceId === null) continue;
    try {
      await tx.transaction(async (sp) => {
        if (t.action === "update") {
          await sp.execute(
            sql`update public.purchase_prices set customer_price_ore = ${t.targetOre}
                where organization_id = ${orgId}::uuid and id = ${t.priceId}::uuid
                  and valid_from = ${today}::date
                  and customer_price_ore is distinct from ${t.targetOre}`,
          );
        } else {
          await sp.execute(
            sql`insert into public.purchase_prices
                  (organization_id, title_id, unit_cost_ore, customer_price_ore, valid_from, note)
                values (${orgId}::uuid, ${t.titleId}::uuid, ${t.unitCostOre}, ${t.targetOre},
                        ${today}::date, ${AUTO_NOTE})
                on conflict (organization_id, title_id, valid_from) do update
                  set customer_price_ore = excluded.customer_price_ore
                  where purchase_prices.customer_price_ore is distinct from excluded.customer_price_ore`,
          );
        }
      });
      changed.push({ titleId: t.titleId, name: t.name, fromOre: t.currentOre, toOre: t.targetOre });
    } catch (error) {
      const pg = pgErrorOf(error);
      if (!pg) throw error;
      failed.push({ titleId: t.titleId, name: t.name, message: pg.message ?? pg.code });
    }
  }
  if (changed.length > 0 || failed.length > 0) {
    console.info(
      JSON.stringify({
        event: "customer_target",
        organizationId: orgId,
        changed: changed.length,
        failed: failed.length,
      }),
    );
  }
  return { ran: true, changed, failed, plan };
}

/** Samma körning som systemet (synken): en egen transaktion, fel loggas och kastas inte. */
export async function runCustomerTargetsAsSystem(
  db: Db,
  orgId: string,
  opts: { readonly now: Date; readonly titleIds?: readonly string[] | null },
): Promise<TargetRunResult> {
  try {
    return await db.transaction((tx) => applyCustomerTargetsTx(tx, orgId, opts));
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "customer_target_failed",
        organizationId: orgId,
        message: error instanceof Error ? error.message.slice(0, 200) : "okänt fel",
      }),
    );
    return NOT_RUN;
  }
}

/**
 * Efter en ändring som användaren gjorde (inköpspris, pris i "Ändra vara"): samma körning
 * som användaren (RLS). Ett fel här får aldrig stoppa själva ändringen, så det loggas bara.
 */
export async function runCustomerTargetsAfterChange(
  user: SessionUser,
  orgId: string,
  titleIds: readonly string[] | null,
  now: Date = new Date(),
): Promise<TargetRunResult> {
  try {
    return await withUserDbFor(user, (tx) => applyCustomerTargetsTx(tx, orgId, { now, titleIds }));
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "customer_target_failed",
        organizationId: orgId,
        message: error instanceof Error ? error.message.slice(0, 200) : "okänt fel",
      }),
    );
    return NOT_RUN;
  }
}

// ---------------------------------------------------------------------------
// Inköpspriser: inställningen, läget per titel och "Räkna om nu"
// ---------------------------------------------------------------------------

export class TargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TargetError";
  }
}

export interface TargetOverview {
  readonly setting: TargetSetting;
  /** Demo-organisationen: inställningen finns inte. */
  readonly demo: boolean;
  readonly cardFeeBp: number;
  readonly plan: readonly TitleTarget[];
}

/** Inställningen och läget per titel (ägare, admin och läsare). */
export async function loadTargetOverviewFor(
  user: SessionUser,
  orgId: string,
  now: Date = new Date(),
): Promise<TargetOverview | null> {
  await requireRoleFor(user, orgId, ["owner", "admin", "viewer"]);
  return withUserDbFor(user, async (tx) => {
    const [tz] = await query<{ timezone: string }>(
      tx,
      sql`select timezone from public.organizations where id = ${orgId}::uuid`,
    );
    if (!tz) return null;
    const today = businessToday(now, tz.timezone);
    const state = await orgState(tx, orgId, today);
    if (!state) return null;
    const inputs = await loadInputs(tx, orgId, today, null);
    return {
      setting: state.setting,
      demo: state.isDemo,
      cardFeeBp: state.cardFeeBp,
      plan: planTargets(
        inputs,
        { targetBp: state.setting.targetBp, cardFeeBp: state.cardFeeBp },
        today,
      ),
    };
  });
}

/**
 * Sparar inställningen (ägare och admin) och räknar om direkt när den är på. Demo kan
 * inte slå på den.
 */
export async function saveTargetSettingFor(
  user: SessionUser,
  orgId: string,
  input: { readonly enabled: boolean; readonly targetBp: number },
  now: Date = new Date(),
): Promise<TargetRunResult> {
  await requireRoleFor(user, orgId, ["owner", "admin"]);
  if (
    !Number.isSafeInteger(input.targetBp) ||
    input.targetBp < MIN_TARGET_BP ||
    input.targetBp > MAX_TARGET_BP
  ) {
    throw new TargetError("Skriv en andel mellan 1 och 99 %.");
  }
  return withUserDbFor(user, async (tx) => {
    const [org] = await query<{ is_demo: boolean }>(
      tx,
      sql`select is_demo from public.organizations where id = ${orgId}::uuid`,
    );
    if (!org) throw new TargetError("Organisationen finns inte.");
    if (org.is_demo && input.enabled) throw new TargetError("Går inte i demon.");
    const updated = await query<{ id: string }>(
      tx,
      sql`update public.organization_settings
          set store_target_enabled = ${input.enabled}, store_target_bp = ${input.targetBp}
          where organization_id = ${orgId}::uuid
          returning id`,
    );
    if (updated.length === 0) {
      await tx.execute(
        sql`insert into public.organization_settings
              (organization_id, store_target_enabled, store_target_bp)
            values (${orgId}::uuid, ${input.enabled}, ${input.targetBp})`,
      );
    }
    return applyCustomerTargetsTx(tx, orgId, { now });
  });
}

/** "Räkna om nu" (ägare och admin). */
export async function recomputeTargetsFor(
  user: SessionUser,
  orgId: string,
  now: Date = new Date(),
): Promise<TargetRunResult> {
  await requireRoleFor(user, orgId, ["owner", "admin"]);
  return withUserDbFor(user, (tx) => applyCustomerTargetsTx(tx, orgId, { now }));
}

// ---------------------------------------------------------------------------
// Priset i automaterna (machine_sale_prices)
// ---------------------------------------------------------------------------

/**
 * Sparar priset per titel för en automat enligt en läsning av facken (som systemet).
 * Titlar som inte längre står i automaten tas bort. Skriver bara det som ändrats; ger de
 * titlar vars pris ändrades eller kom till.
 */
export async function writeMachineSalePrices(
  tx: Tx,
  input: {
    readonly organizationId: string;
    readonly machineId: string;
    /** Priset per titel (öre). En titel utan pris (okänt) tas inte med och rörs inte. */
    readonly prices: ReadonlyMap<string, number>;
    /** Alla titlar i automaten nu (med eller utan känt pris). */
    readonly titleIds: ReadonlySet<string>;
    readonly at: Date;
  },
): Promise<string[]> {
  const org = input.organizationId;
  const existing = await query<{ title_id: string; price_ore: string | number }>(
    tx,
    sql`select title_id, price_ore from public.machine_sale_prices
        where organization_id = ${org}::uuid and machine_id = ${input.machineId}::uuid`,
  );
  const had = new Map(existing.map((r) => [r.title_id, Number(r.price_ore)]));
  const touched: string[] = [];
  for (const [titleId, priceOre] of input.prices) {
    if (!Number.isSafeInteger(priceOre) || priceOre <= 0 || priceOre > 100_000_000) continue;
    if (had.get(titleId) === priceOre) continue;
    await tx.execute(
      sql`insert into public.machine_sale_prices
            (organization_id, machine_id, title_id, price_ore, seen_at)
          values (${org}::uuid, ${input.machineId}::uuid, ${titleId}::uuid, ${priceOre},
                  ${input.at.toISOString()}::timestamptz)
          on conflict (organization_id, machine_id, title_id) do update
            set price_ore = excluded.price_ore, seen_at = excluded.seen_at`,
    );
    touched.push(titleId);
  }
  const gone = [...had.keys()].filter((id) => !input.titleIds.has(id));
  if (gone.length > 0) {
    await tx.execute(
      sql`delete from public.machine_sale_prices
          where organization_id = ${org}::uuid and machine_id = ${input.machineId}::uuid
            and title_id in (${sql.join(
              gone.map((id) => sql`${id}::uuid`),
              sql`, `,
            )})`,
    );
    touched.push(...gone);
  }
  return touched;
}

/**
 * "Ändra vara" ändrade priset på en vara i Awish: alla automater där titeln står får det
 * nya priset (en vara har ett pris i Awish). Som användaren (ägare och admin).
 */
export async function setTitleSalePriceTx(
  tx: Tx,
  orgId: string,
  titleId: string,
  priceOre: number,
  at: Date,
): Promise<number> {
  const rows = await query<{ id: string }>(
    tx,
    sql`update public.machine_sale_prices
        set price_ore = ${priceOre}, seen_at = ${at.toISOString()}::timestamptz
        where organization_id = ${orgId}::uuid and title_id = ${titleId}::uuid
          and price_ore <> ${priceOre}
        returning id`,
  );
  return rows.length;
}

/**
 * Priset på en titel ändrades i appens "Ändra vara": spara det för automaterna och räkna om
 * pris mot kund för titeln direkt (som användaren). Fel loggas och stoppar inte ändringen.
 */
export async function salePriceChangedFor(
  user: SessionUser,
  orgId: string,
  titleId: string,
  priceOre: number,
  now: Date = new Date(),
): Promise<TargetRunResult> {
  try {
    return await withUserDbFor(user, async (tx) => {
      await setTitleSalePriceTx(tx, orgId, titleId, priceOre, now);
      return applyCustomerTargetsTx(tx, orgId, { now, titleIds: [titleId] });
    });
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "customer_target_failed",
        organizationId: orgId,
        message: error instanceof Error ? error.message.slice(0, 200) : "okänt fel",
      }),
    );
    return NOT_RUN;
  }
}

/** Dagens datum i organisationens tidszon (för tester och anropare utan vy). */
export async function orgToday(tx: Tx | Db, orgId: string, now: Date): Promise<IsoDate | null> {
  const [r] = await query<{ timezone: string }>(
    tx,
    sql`select timezone from public.organizations where id = ${orgId}::uuid`,
  );
  return r ? businessToday(now, r.timezone) : null;
}
