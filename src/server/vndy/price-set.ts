/**
 * Försäljningspriset för en vara i en Vndy-automat, från automatens sida (fliken Lager,
 * "Priser i Vndy"). Reglerna i ./price-set-model.ts, docs/vndy-api.md ("Priser").
 *
 * Säkerhet (samma mönster som "Redigera vara" för Awish, src/server/awish/edit-good.ts):
 *  - Bara ägare och admin (rollen kontrolleras här, inte bara i sidan). Demon har inga
 *    Vndy-automater (vndyMachinesOf tar aldrig en demo-organisation) och åtgärden nekar den.
 *  - Förhandsvisning först: facken läses i Vndy och planen (facken, gammalt och nytt pris,
 *    vägen) får ett fingeravtryck. "Skicka till Vndy" läser facken igen och skickar ingenting
 *    om något ändrats under tiden.
 *  - En skrivning i taget per automat (samma lån som sändningen av antal, ./push.ts).
 *  - Upp till 1000 kr: PUT …/slots/{n}/price per fack, med en Idempotency-Key per fack och
 *    ändring. Svarar Vndy inte skickas samma anrop med samma nyckel en gång till.
 *  - Över 1000 kr: planogrammets utkast, bara när det är tomt. Efter PATCH läses utkastet
 *    igen och tillämpas bara om det innehåller just våra fack: andras ändringar tillämpas aldrig.
 *  - Varje ändring loggas (public.vndy_price_changes: vem, när, automat, vara, facken med
 *    gammalt och nytt pris, utfallet). Systemrollen skriver; ägare och admin läser.
 *  - Efteråt läses facken igen och sparas (vndy_lanes, historiken med källan Binderlab) och
 *    prisvakten körs, så att ett larm för facket stängs direkt. Ett fack där Vndy inte svarade
 *    men som visar det nya priset efteråt räknas som sparat (läsningen avgör, inte svaret).
 *  - Hela sändningen har en tidsgräns (PRICE_SEND_BUDGET_MS, sidans maxDuration är längre):
 *    tar tiden slut skickas inget mer, loggen avslutas och facken läses som vanligt.
 *  - Token läses ur Vault och står aldrig i ett fel eller en logg.
 */

import "server-only";

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";

import { getServiceDb, type Db } from "@/db/client";
import { withUserDbFor } from "@/server/access";
import { requireViewerRole, type Viewer } from "@/server/data/core/loaders";
import { OPERATOR_ROLES } from "@/server/data/core/types";

import { VndyError, type VndyApi, type VndySlot } from "./client";
import { lockVndySource } from "./import";
import { checkVndyPrices, loadPriceGuard } from "./price-guard";
import {
  parsePriceKr,
  planVndyPrice,
  PricePlanError,
  priceKrText,
  pricePlanFingerprint,
  vndyDraftKey,
  vndyPriceKey,
  type PriceLaneChange,
  type PricePlan,
  type PriceRoute,
} from "./price-set-model";
import { lockMachine, unlockMachine, vndyMachinesOf } from "./push";
import { defaultVndyConnect, loadVndySource, query, readVndyToken } from "./source";
import { saveVndyLanes } from "./stock";

export class VndyPriceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VndyPriceError";
  }
}

export interface VndyPriceDeps {
  serviceDb?: Db;
  connect?: (token: string) => VndyApi;
  env?: Record<string, string | undefined>;
  now?: () => Date;
  /** Så länge en ändring väntar på en annan skrivning till samma automat (ms). */
  lockWaitMs?: number;
  /** Tiden för hela sändningen (ms, standard PRICE_SEND_BUDGET_MS). */
  sendBudgetMs?: number;
  /** Klockan för tidsgränsen (ms). */
  clock?: () => number;
}

/**
 * Tiden för en sändning, räknat från start (inklusive väntan på lånet). Ett anrop som startar
 * strax före gränsen kan ta två försök à 8 s, och facken läses en gång till efteråt: sidan
 * (automater/[automat]/page.tsx) har maxDuration 90 s, så att loggen alltid hinner avslutas.
 */
export const PRICE_SEND_BUDGET_MS = 45_000;

const OUT_OF_TIME_MESSAGE =
  "Tiden tog slut innan alla fack hann skickas. Kontrollera priserna och försök igen.";

export interface VndyPriceInput {
  readonly machineId: string;
  readonly productId: string;
  readonly priceOre: number;
}

export const STALE_PRICE_MESSAGE =
  "Facken eller priserna i Vndy har ändrats sedan förhandsvisningen. Förhandsgranska igen.";

const DIRTY_DRAFT_MESSAGE =
  "Planogrammets utkast i Vndy har ändringar som inte är tillämpade. Tillämpa eller ta bort dem i Vndy först: Binderlab tillämpar aldrig någon annans ändringar.";

/** Kontrollerar indata (priset skrivs i kronor). */
export function cleanVndyPriceInput(input: unknown): VndyPriceInput {
  const o = (input ?? {}) as Record<string, unknown>;
  const machineId = typeof o.machineId === "string" ? o.machineId : "";
  if (!/^[0-9a-f-]{36}$/i.test(machineId)) throw new VndyPriceError("Automaten saknas.");
  const productId = typeof o.productId === "string" ? o.productId.trim() : "";
  if (productId === "" || productId.length > 120) throw new VndyPriceError("Varan saknas.");
  const priceOre = parsePriceKr(o.price);
  if (priceOre === null) {
    throw new VndyPriceError("Skriv priset i kronor, till exempel 149 eller 149,50.");
  }
  return { machineId, productId, priceOre };
}

function cleanFingerprint(input: unknown): string {
  const f = ((input ?? {}) as Record<string, unknown>).fingerprint;
  if (typeof f !== "string" || !/^[0-9a-f]{32}$/.test(f)) {
    throw new VndyPriceError("Förhandsgranska priset först.");
  }
  return f;
}

type MachineRow = Awaited<ReturnType<typeof vndyMachinesOf>>[number];

interface Ctx {
  readonly viewer: Viewer;
  readonly input: VndyPriceInput;
  readonly db: Db;
  readonly org: string;
  readonly row: MachineRow;
  readonly sourceId: string;
  readonly api: VndyApi;
  readonly now: () => Date;
}

async function prepare(viewer: Viewer, raw: unknown, deps: VndyPriceDeps): Promise<Ctx> {
  await requireViewerRole(viewer, OPERATOR_ROLES);
  const input = cleanVndyPriceInput(raw);
  const db = deps.serviceDb ?? getServiceDb();
  const org = viewer.organization.id;
  const [row] = await vndyMachinesOf(db, org, [input.machineId]);
  if (!row) throw new VndyPriceError("Automaten är inte kopplad till Vndy.");
  const source = await loadVndySource(db, row.source_id);
  const token = source ? await readVndyToken(db, source).catch(() => null) : null;
  if (!source || !token) {
    throw new VndyPriceError("Ingen token för Vndy är sparad (Datakällor → Vndy).");
  }
  const env = deps.env ?? process.env;
  const api = (deps.connect ?? ((t: string) => defaultVndyConnect(t, env)))(token);
  return {
    viewer,
    input,
    db,
    org,
    row,
    sourceId: source.id,
    api,
    now: deps.now ?? (() => new Date()),
  };
}

/** Planen mot facken som de är i Vndy nu, med titelns inköpspris och vanliga pris. */
async function planFor(ctx: Ctx, slots: readonly VndySlot[]): Promise<PricePlan> {
  const [product] = await query<{ title_id: string | null }>(
    ctx.db,
    sql`select title_id::text as title_id from public.vndy_products
        where organization_id = ${ctx.org}::uuid and data_source_id = ${ctx.sourceId}::uuid
          and product_id = ${ctx.input.productId}`,
  );
  const titleId = product?.title_id ?? null;
  // Inköpspriset och de vanliga priserna som användaren (ägare och admin läser dem).
  const guard = titleId
    ? await withUserDbFor(ctx.viewer.user, (tx) =>
        loadPriceGuard(tx, ctx.org, ctx.input.machineId, ctx.now()),
      )
    : null;
  try {
    return planVndyPrice({
      lanes: slots.map((s) => ({
        slotNo: s.slotNo,
        productId: s.productId,
        name: s.name,
        priceOre: s.priceOre,
        hidden: s.hidden,
      })),
      productId: ctx.input.productId,
      priceOre: ctx.input.priceOre,
      titleId,
      unitCostOre: titleId ? (guard?.unitCostByTitle.get(titleId) ?? null) : null,
      otherPrices: titleId ? (guard?.otherPrices.get(titleId) ?? []) : [],
    });
  } catch (error) {
    if (error instanceof PricePlanError) throw new VndyPriceError(error.message);
    throw error;
  }
}

function vndyMessage(error: unknown, fallback: string): string {
  if (error instanceof VndyError) return error.message;
  if (error instanceof VndyPriceError) return error.message;
  return fallback;
}

/** "fack 13", "fack 13 och 14", "fack 13, 14 och 15". */
export function slotListText(slots: readonly number[]): string {
  if (slots.length === 0) return "inga fack";
  if (slots.length === 1) return `fack ${slots[0]}`;
  return `fack ${slots.slice(0, -1).join(", ")} och ${slots.at(-1)}`;
}

export interface VndyPricePreview {
  readonly machineId: string;
  readonly productId: string;
  readonly productName: string | null;
  readonly priceOre: number;
  readonly route: PriceRoute;
  readonly lanes: readonly PriceLaneChange[];
  readonly changed: number;
  readonly hiddenSlots: readonly number[];
  readonly unitCostOre: number | null;
  readonly marginOre: number | null;
  readonly marginPct: number | null;
  readonly warnings: readonly { severity: "critical" | "warning"; text: string }[];
  /** Något stoppar ändringen (t.ex. planogrammets utkast har andras ändringar). */
  readonly blocking: string | null;
  /** Alla fack har redan priset. */
  readonly nothingToDo: boolean;
  readonly fingerprint: string;
}

/** Förhandsvisningen: facken som ändras, gammalt → nytt pris, inköpspris och marginal. */
export async function previewVndyPriceFor(
  viewer: Viewer,
  raw: unknown,
  deps: VndyPriceDeps = {},
): Promise<VndyPricePreview> {
  const ctx = await prepare(viewer, raw, deps);
  let plan: PricePlan;
  let blocking: string | null = null;
  try {
    const slots = await ctx.api.slots(ctx.row.external_id);
    plan = await planFor(ctx, slots);
    if (plan.route === "planogram" && plan.changes.length > 0) {
      const draft = await ctx.api.planogramDraft(ctx.row.external_id);
      if (draft.dirty) blocking = DIRTY_DRAFT_MESSAGE;
    }
  } catch (error) {
    if (error instanceof VndyPriceError) throw error;
    throw new VndyPriceError(vndyMessage(error, "Vndy gick inte att läsa just nu."));
  }
  return {
    machineId: ctx.input.machineId,
    productId: plan.productId,
    productName: plan.productName,
    priceOre: plan.priceOre,
    route: plan.route,
    lanes: plan.lanes,
    changed: plan.changes.length,
    hiddenSlots: plan.hiddenSlots,
    unitCostOre: plan.unitCostOre,
    marginOre: plan.marginOre,
    marginPct: plan.marginPct,
    warnings: plan.warnings.map((w) => ({ severity: w.severity, text: w.text })),
    blocking,
    nothingToDo: plan.changes.length === 0,
    fingerprint: pricePlanFingerprint(ctx.input.machineId, plan),
  };
}

/** Ett fack i loggen (vndy_price_changes.lanes). */
interface LaneLog {
  slotNo: number;
  from: number | null;
  to: number;
  ok: boolean | null;
  /** Priset i facket när facken lästes efteråt (null = okänt). */
  after?: number | null;
  error?: string;
}

export interface VndyPriceResult {
  readonly status: "saved" | "partial" | "nothing";
  readonly message: string;
  /** Fack som fick det nya priset. */
  readonly sent: number;
}

/**
 * Ett anrop till Vndy; svarar Vndy inte skickas samma anrop (samma nyckel) en gång till, så
 * länge tiden räcker.
 */
async function once<T>(fn: () => Promise<T>, timeLeft: () => boolean): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (!(error instanceof VndyError) || error.kind !== "network" || !timeLeft()) throw error;
    return fn();
  }
}

/**
 * Skickar priset till Vndy efter förhandsvisningen. Kastar VndyPriceError när inget skrevs;
 * gick en del fram blir status "partial" med en tydlig text.
 */
export async function setVndyPriceFor(
  viewer: Viewer,
  raw: unknown,
  deps: VndyPriceDeps = {},
): Promise<VndyPriceResult> {
  const fingerprint = cleanFingerprint(raw);
  const clock = deps.clock ?? Date.now;
  const deadlineAt = clock() + (deps.sendBudgetMs ?? PRICE_SEND_BUDGET_MS);
  const timeLeft = () => clock() < deadlineAt;
  const ctx = await prepare(viewer, raw, deps);
  const { db, org, row, api } = ctx;
  const changeId = randomUUID();
  const locked = await lockMachine(
    db,
    org,
    row.machine_id,
    changeId,
    deps.lockWaitMs ?? 15_000,
  ).catch(() => false);
  if (!locked) {
    throw new VndyPriceError(
      "En annan skrivning till Vndy pågår för automaten. Försök igen om en stund.",
    );
  }
  const lanesLog: LaneLog[] = [];
  let logged = false;
  let finished = false;
  let plan: PricePlan | null = null;
  try {
    let slots: VndySlot[];
    try {
      slots = await api.slots(row.external_id);
    } catch (error) {
      throw new VndyPriceError(vndyMessage(error, "Vndy gick inte att läsa just nu."));
    }
    plan = await planFor(ctx, slots);
    if (pricePlanFingerprint(ctx.input.machineId, plan) !== fingerprint) {
      throw new VndyPriceError(STALE_PRICE_MESSAGE);
    }
    if (plan.changes.length === 0) {
      return {
        status: "nothing",
        message: `Priset är redan ${priceKrText(plan.priceOre)} i ${slotListText(plan.lanes.map((l) => l.slotNo))}.`,
        sent: 0,
      };
    }
    for (const c of plan.changes)
      lanesLog.push({ slotNo: c.slotNo, from: c.fromOre, to: c.toOre, ok: null });
    await insertLog(db, {
      id: changeId,
      org,
      sourceId: ctx.sourceId,
      machineId: row.machine_id,
      plan,
      lanes: lanesLog,
      actorId: viewer.user.userId,
    });
    logged = true;

    let failure: string | null = null;
    let confirmedDespite: string | null = null;
    if (plan.route === "slot") {
      for (const l of lanesLog) {
        if (!timeLeft()) {
          failure = OUT_OF_TIME_MESSAGE;
          for (const rest of lanesLog) {
            if (rest.ok === null) {
              rest.ok = false;
              rest.error = "budget";
            }
          }
          break;
        }
        const key = vndyPriceKey(changeId, l.slotNo, l.to);
        try {
          await once(
            () =>
              api.setSlotPrice(row.external_id, l.slotNo, { priceOre: l.to, idempotencyKey: key }),
            timeLeft,
          );
          l.ok = true;
        } catch (error) {
          l.ok = false;
          l.error = error instanceof VndyError ? error.kind : "other";
          failure = vndyMessage(error, "Vndy tog inte emot priset.");
          // Resten skickas inte: ägaren ser vilka fack som fick priset.
          break;
        }
      }
    } else {
      failure = timeLeft()
        ? await viaPlanogram(api, row.external_id, changeId, plan, lanesLog, timeLeft)
        : failAll(lanesLog, OUT_OF_TIME_MESSAGE, "budget");
    }

    // Facken läses igen: vndy_lanes, historiken och prisvakten ser det nya priset direkt.
    const at = ctx.now();
    const fresh = await api.slots(row.external_id).catch(() => null);
    if (fresh) {
      for (const l of lanesLog) {
        const s = fresh.find((x) => x.slotNo === l.slotNo);
        l.after = s ? s.priceOre : null;
        // Svarade Vndy inte (eller fel) men facket visar det nya priset: skrivningen gick fram.
        if (l.ok !== true && l.after === l.to) {
          l.ok = true;
          l.error = "confirmed_after_read";
        }
      }
      // Alla fack visar det nya priset: felet gäller inte längre (bara loggen nämner det).
      if (failure && lanesLog.every((l) => l.ok)) {
        confirmedDespite = failure;
        failure = null;
      }
      await saveAfter(db, {
        org,
        sourceId: ctx.sourceId,
        sourceMachineId: row.source_machine_id,
        slots: fresh,
        at,
        written: lanesLog.filter((l) => l.ok).map((l) => l.slotNo),
      }).catch((error: unknown) => {
        console.error(
          "[vndy] priset: facken sparades inte",
          error instanceof Error ? error.name : "fel",
        );
      });
    }
    await checkVndyPrices(db, { org, machineId: row.machine_id, now: at });

    const ok = lanesLog.filter((l) => l.ok);
    // Svarade Vndy ja men visar ett annat pris efteråt: sägs tydligt.
    const unconfirmed = fresh ? ok.filter((l) => l.after !== l.to).map((l) => l.slotNo) : [];
    const status: "ok" | "partial" | "failed" =
      ok.length === 0 ? "failed" : ok.length < lanesLog.length || failure ? "partial" : "ok";
    await finishLog(db, org, changeId, {
      status,
      lanes: lanesLog,
      error:
        failure ??
        (unconfirmed.length
          ? `Vndy visar ett annat pris i ${slotListText(unconfirmed)}.`
          : confirmedDespite
            ? `Bekräftat när facken lästes igen: ${confirmedDespite}`
            : null),
    });
    finished = true;
    const price = priceKrText(plan.priceOre);
    if (status === "failed") {
      throw new VndyPriceError(`Priset sparades inte i Vndy. ${failure ?? ""}`.trim());
    }
    const okText = slotListText(ok.map((l) => l.slotNo));
    const notSent = lanesLog.filter((l) => !l.ok).map((l) => l.slotNo);
    const confirmText =
      unconfirmed.length > 0
        ? ` Vndy visar ännu ett annat pris i ${slotListText(unconfirmed)}: kontrollera i Vndy.`
        : "";
    if (status === "partial") {
      return {
        status: "partial",
        message:
          `Priset ${price} sparades i ${okText}, men inte i ${slotListText(notSent)}. ${failure ?? ""}${confirmText}`.trim(),
        sent: ok.length,
      };
    }
    return {
      status: "saved",
      message: `Priset ${price} är sparat i Vndy för ${okText}.${confirmText}`,
      sent: ok.length,
    };
  } catch (error) {
    if (logged && !finished) {
      // Oväntat fel efter att loggen skapats: utfallet sparas ändå.
      await finishLog(db, org, changeId, {
        status: lanesLog.some((l) => l.ok) ? "partial" : "failed",
        lanes: lanesLog,
        error: vndyMessage(error, "Oväntat fel."),
      }).catch(() => undefined);
    }
    if (error instanceof VndyPriceError) throw error;
    console.error("[vndy] priset", error instanceof Error ? error.name : "fel");
    throw new VndyPriceError(vndyMessage(error, "Priset kunde inte skickas till Vndy just nu."));
  } finally {
    await unlockMachine(db, org, row.machine_id, changeId);
  }
}

/**
 * Över 1000 kr: planogrammets utkast. Bara när utkastet är tomt, och tillämpas bara om
 * utkastet efter PATCH innehåller just våra fack. Ger felet (text) eller null.
 */
function failAll(lanes: LaneLog[], text: string, kind: string): string {
  for (const l of lanes) {
    l.ok = false;
    l.error = kind;
  }
  return text;
}

async function viaPlanogram(
  api: VndyApi,
  externalId: string,
  changeId: string,
  plan: PricePlan,
  lanes: LaneLog[],
  timeLeft: () => boolean,
): Promise<string | null> {
  const fail = (text: string, kind: string) => failAll(lanes, text, kind);
  let draft;
  try {
    draft = await api.planogramDraft(externalId);
  } catch (error) {
    return fail(vndyMessage(error, "Planogrammets utkast gick inte att läsa."), "read");
  }
  if (draft.dirty) return fail(DIRTY_DRAFT_MESSAGE, "draft_not_empty");
  const ours = new Map(lanes.map((l) => [l.slotNo, l.to]));
  try {
    await once(
      () =>
        api.stagePlanogramPrices(externalId, {
          revision: draft.revision,
          slots: lanes.map((l) => ({
            slotNo: l.slotNo,
            productId: plan.productId,
            priceOre: l.to,
          })),
          idempotencyKey: vndyDraftKey(changeId, "stage"),
        }),
      timeLeft,
    );
  } catch (error) {
    return fail(vndyMessage(error, "Vndy tog inte emot utkastet."), "stage");
  }
  // Utkastet läses igen: bara våra fack får ligga där innan det tillämpas.
  let check;
  try {
    check = await api.planogramDraft(externalId);
  } catch (error) {
    return fail(
      `${vndyMessage(error, "Planogrammets utkast gick inte att läsa.")} Priset ligger i utkastet i Vndy men är inte tillämpat.`,
      "read",
    );
  }
  // Exakt våra fack, var och en med vår vara (eller ingen varuändring) och vårt pris.
  const stagedSlots = new Set(check.staged.map((s) => s.slotNo));
  const onlyOurs =
    check.staged.length === ours.size &&
    stagedSlots.size === ours.size &&
    [...ours.keys()].every((n) => stagedSlots.has(n)) &&
    check.staged.every(
      (s) =>
        s.slotNo !== null &&
        s.priceOre !== null &&
        s.priceOre === ours.get(s.slotNo) &&
        (s.productId === null || s.productId === plan.productId),
    );
  if (!onlyOurs) {
    return fail(
      "Planogrammets utkast i Vndy innehåller något annat än den här ändringen, så inget tillämpades. Vårt pris kan ligga kvar i utkastet utan att gälla: kontrollera utkastet i Vndy.",
      "draft_changed",
    );
  }
  try {
    await once(
      () =>
        api.applyPlanogramDraft(externalId, { idempotencyKey: vndyDraftKey(changeId, "apply") }),
      timeLeft,
    );
  } catch (error) {
    return fail(
      `${vndyMessage(error, "Vndy tillämpade inte utkastet.")} Priset ligger i utkastet i Vndy men är inte tillämpat.`,
      "apply",
    );
  }
  for (const l of lanes) l.ok = true;
  return null;
}

/** Facken efter ändringen: sparas, och historikens prisrader för våra fack får källan Binderlab. */
async function saveAfter(
  db: Db,
  input: {
    org: string;
    sourceId: string;
    sourceMachineId: string;
    slots: readonly VndySlot[];
    at: Date;
    written: readonly number[];
  },
): Promise<void> {
  await db.transaction(async (tx) => {
    await lockVndySource(tx, input.sourceId);
    // Köpen sedan förra läsningen är inte inlästa här: inga hopp i antalet sparas.
    await saveVndyLanes(tx, {
      org: input.org,
      sourceId: input.sourceId,
      sourceMachineId: input.sourceMachineId,
      slots: input.slots,
      at: input.at,
      salesComplete: false,
    });
    if (input.written.length > 0) {
      await tx.execute(
        sql`update public.vndy_lane_events set source = 'binderlab'
            where organization_id = ${input.org}::uuid
              and source_machine_id = ${input.sourceMachineId}::uuid
              and kind = 'pris' and source = 'utanfor'
              and read_at = ${input.at.toISOString()}::timestamptz
              and slot_no in (select (e #>> '{}')::int
                              from jsonb_array_elements(${JSON.stringify(input.written)}::jsonb) e)`,
      );
    }
  });
}

async function insertLog(
  db: Db,
  input: {
    id: string;
    org: string;
    sourceId: string;
    machineId: string;
    plan: PricePlan;
    lanes: LaneLog[];
    actorId: string;
  },
): Promise<void> {
  await db.execute(
    sql`insert into public.vndy_price_changes
          (id, organization_id, data_source_id, machine_id, product_id, product_name, price_ore,
           route, lanes, status, actor_id)
        values (${input.id}::uuid, ${input.org}::uuid, ${input.sourceId}::uuid,
                ${input.machineId}::uuid, ${input.plan.productId},
                ${input.plan.productName ? input.plan.productName.slice(0, 200) : null},
                ${input.plan.priceOre}::bigint, ${input.plan.route},
                ${JSON.stringify(input.lanes)}::jsonb, 'pending', ${input.actorId}::uuid)`,
  );
}

async function finishLog(
  db: Db,
  org: string,
  id: string,
  input: { status: "ok" | "partial" | "failed"; lanes: LaneLog[]; error: string | null },
): Promise<void> {
  await db.execute(
    sql`update public.vndy_price_changes
        set status = ${input.status}, lanes = ${JSON.stringify(input.lanes)}::jsonb,
            error = ${input.error ? input.error.slice(0, 300) : null}, finished_at = now()
        where organization_id = ${org}::uuid and id = ${id}::uuid`,
  );
}
