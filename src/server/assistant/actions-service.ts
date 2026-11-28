/**
 * Åtgärder med bekräftelse (docs/assistent-v2-plan.md, avsnitt 4).
 *
 *   1. Modellen anropar foresla_atgard. proposeActionFor löser upp exakt vad som berörs
 *      (t.ex. order-id:n) och bygger sammanfattningen ur databasen, inte ur modellens text,
 *      och sparar förslaget (private.propose_assistant_action, 30 minuter).
 *   2. Användaren trycker Bekräfta. confirmActionFor tar förslaget en gång
 *      (private.claim_assistant_action: samma användare, ägare eller admin nu, inte utgånget,
 *      status proposed → running), kör det via befintliga tjänster och sparar resultatet.
 *      Ett dubbeltryck eller ett utgånget förslag gör ingenting.
 *
 * Awish ändras aldrig härifrån. Påfyllare, läsare, butiker och demo får inga åtgärder.
 */

import "server-only";

import { sql } from "drizzle-orm";

import type { AssistantActionKind } from "@/db/schema";
import { addDays, type IsoDate } from "@/domain";
import { formatKronor } from "@/lib/format";
import { priceDoubt, priceDoubtText } from "@/app/(app)/inkopspriser/_lib/price-check";
import {
  addPurchasePriceFor,
  correctPurchasePriceFor,
  setCustomerPriceFor,
} from "@/app/(app)/inkopspriser/_lib/data";
import { setTestPurchaseFor } from "@/app/(app)/order/_lib/service";
import { isUuid, requireRoleFor, withUserDbFor } from "@/server/access";
import { isDemoFor } from "@/server/demo/guard";
import { businessToday, type Viewer } from "@/server/data/core/loaders";
import { OPERATOR_ROLES } from "@/server/data/core/types";

import type { ActionProposal } from "./tools/common";

/** Hur länge ett förslag gäller. */
export const ACTION_TTL_MINUTES = 30;
/** Högst så många order i ett testköpsförslag. */
export const MAX_ACTION_ORDERS = 200;

export class ActionInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ActionInputError";
  }
}

export type ProposalInput =
  | {
      readonly typ: "testkop_markera" | "testkop_avmarkera";
      readonly order_id?: readonly string[];
      readonly fran?: IsoDate;
      readonly till?: IsoDate;
      readonly automat?: string;
      readonly belopp_kr?: number;
      readonly awish_namn?: string;
    }
  | {
      readonly typ: "inkopspris";
      readonly titel_id: string;
      readonly inkop_kr: number;
      readonly giltig_fran?: IsoDate;
      readonly ratta_bakat?: boolean;
    }
  | { readonly typ: "kundpris"; readonly titel_id: string; readonly kundpris_kr: number | null }
  | {
      readonly typ: "paminnelse";
      readonly text: string;
      readonly datum: IsoDate;
      readonly klockslag: string;
    };

const kr = (ore: number) => formatKronor(ore / 100);

// ---------------------------------------------------------------------------
// Tid i organisationens tidszon
// ---------------------------------------------------------------------------

/** Tidszonens förskjutning (minuter) vid ett ögonblick. */
function offsetMinutes(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(at);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  const asUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
    get("second"),
  );
  return Math.round((asUtc - at.getTime()) / 60_000);
}

/** Lokal tid (datum + "HH:MM") i tidszonen som ett ögonblick. */
export function localToInstant(date: IsoDate, time: string, timeZone: string): Date {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!m) throw new ActionInputError("Klockslaget skrivs HH:MM.");
  const [y, mo, d] = date.split("-").map(Number) as [number, number, number];
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) throw new ActionInputError("Ogiltigt klockslag.");
  const guess = Date.UTC(y, mo - 1, d, h, min);
  let instant = guess - offsetMinutes(new Date(guess), timeZone) * 60_000;
  // En gång till: förskjutningen kan skilja sig vid sommartidens skifte.
  instant = guess - offsetMinutes(new Date(instant), timeZone) * 60_000;
  return new Date(instant);
}

function localText(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    weekday: "long",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(at);
}

// ---------------------------------------------------------------------------
// Förslag
// ---------------------------------------------------------------------------

interface Resolved {
  readonly kind: AssistantActionKind;
  readonly params: Record<string, unknown>;
  readonly summary: string;
  readonly preview: string[];
  readonly warning?: string | null;
}

async function resolveTestPurchases(
  viewer: Viewer,
  input: Extract<ProposalInput, { typ: "testkop_markera" | "testkop_avmarkera" }>,
): Promise<Resolved> {
  const mark = input.typ === "testkop_markera";
  const ids = (input.order_id ?? []).filter(isUuid).map((id) => id.toLowerCase());
  if ((input.order_id?.length ?? 0) !== ids.length) {
    throw new ActionInputError("Ett order-id är ogiltigt (uuid ur sql_fraga, kolumnen order_id).");
  }
  const hasFilter =
    ids.length > 0 ||
    input.fran !== undefined ||
    input.till !== undefined ||
    input.automat !== undefined ||
    input.belopp_kr !== undefined ||
    input.awish_namn !== undefined;
  if (!hasFilter) {
    throw new ActionInputError(
      "Ange vilka order: order_id, eller urval med datum (fran/till), automat, belopp_kr eller awish_namn.",
    );
  }
  const org = viewer.organization.id;
  const tz = viewer.organization.timezone;
  const rows = (await withUserDbFor(viewer.user, async (tx) =>
    Array.from(
      await tx.execute(sql`
        select o.id::text as id, o.business_date::text as d,
               to_char(o.ordered_at at time zone ${tz}, 'HH24:MI') as t,
               m.code as automat, o.raw_title, o.amount_ore::bigint as a
        from public.orders o
        left join public.machines m on m.organization_id = o.organization_id and m.id = o.machine_id
        where o.organization_id = ${org}::uuid
          and ${mark ? sql`o.test_purchase_at is null` : sql`o.test_purchase_at is not null`}
          ${ids.length > 0 ? sql`and o.id = any(${`{${ids.join(",")}}`}::uuid[])` : sql``}
          ${input.fran ? sql`and o.business_date >= ${input.fran}::date` : sql``}
          ${input.till ? sql`and o.business_date <= ${input.till}::date` : sql``}
          ${input.automat ? sql`and (lower(m.code) = lower(${input.automat}) or lower(m.name) = lower(${input.automat}))` : sql``}
          ${input.belopp_kr !== undefined ? sql`and o.amount_ore = ${Math.round(input.belopp_kr * 100)}` : sql``}
          ${input.awish_namn !== undefined ? sql`and lower(o.raw_title) = lower(${input.awish_namn})` : sql``}
        order by o.ordered_at
        limit ${MAX_ACTION_ORDERS + 1}`),
    ),
  )) as Array<{
    id: string;
    d: string;
    t: string;
    automat: string | null;
    raw_title: string;
    a: number | string;
  }>;
  if (rows.length === 0) {
    throw new ActionInputError(
      mark
        ? "Inga order matchar urvalet (eller så är de redan testköp)."
        : "Inga testköp matchar urvalet.",
    );
  }
  if (rows.length > MAX_ACTION_ORDERS) {
    throw new ActionInputError(`Urvalet ger fler än ${MAX_ACTION_ORDERS} order. Snäva in det.`);
  }
  const total = rows.reduce((n, r) => n + Number(r.a), 0);
  const first = rows[0]!;
  const last = rows[rows.length - 1]!;
  const span = first.d === last.d ? first.d : `${first.d}–${last.d}`;
  return {
    kind: input.typ,
    params: { orderIds: rows.map((r) => r.id) },
    summary: `${mark ? "Markera" : "Ta bort markeringen på"} ${rows.length} ${rows.length === 1 ? "order" : "order"} ${mark ? "som testköp" : "som testköp"} (${span}, totalt ${kr(total)}).`,
    preview: rows
      .slice(0, 12)
      .map(
        (r) =>
          `${r.d} ${r.t} · ${r.automat ?? "okänd automat"} · ${r.raw_title} · ${kr(Number(r.a))}`,
      )
      .concat(rows.length > 12 ? [`… och ${rows.length - 12} till`] : []),
  };
}

async function titleName(viewer: Viewer, titleId: string): Promise<string> {
  const rows = (await withUserDbFor(viewer.user, async (tx) =>
    Array.from(
      await tx.execute(sql`select name from public.titles
        where organization_id = ${viewer.organization.id}::uuid and id = ${titleId}::uuid
          and merged_into_id is null`),
    ),
  )) as Array<{ name: string }>;
  if (!rows[0]) throw new ActionInputError("Titeln finns inte (eller är sammanslagen).");
  return rows[0].name;
}

async function resolvePurchasePrice(
  viewer: Viewer,
  input: Extract<ProposalInput, { typ: "inkopspris" }>,
  today: IsoDate,
): Promise<Resolved> {
  if (!isUuid(input.titel_id)) throw new ActionInputError("Okänd titel.");
  const name = await titleName(viewer, input.titel_id);
  const unitCostOre = Math.round(input.inkop_kr * 100);
  if (!Number.isFinite(unitCostOre) || unitCostOre < 0)
    throw new ActionInputError("Ogiltigt pris.");
  const validFrom = input.giltig_fran ?? today;
  const refRows = await withUserDbFor(viewer.user, async (tx) =>
    Array.from(
      await tx.execute(sql`
        select (select unit_cost_ore from public.purchase_prices p
                 where p.organization_id = ${viewer.organization.id}::uuid and p.title_id = ${input.titel_id}::uuid
                   and p.valid_from <= ${validFrom}::date order by valid_from desc limit 1)::bigint as old,
               (select round(avg(amount_ore)) from public.orders o
                 where o.organization_id = ${viewer.organization.id}::uuid and o.title_id = ${input.titel_id}::uuid
                   and o.test_purchase_at is null and o.amount_ore > 100
                   and o.business_date >= ${addDays(today, -60)}::date)::bigint as sale`),
    ),
  );
  const ref = refRows[0] as
    { old: number | string | null; sale: number | string | null } | undefined;
  const oldOre = ref?.old === null || ref?.old === undefined ? null : Number(ref.old);
  const saleOre = ref?.sale === null || ref?.sale === undefined ? null : Number(ref.sale);
  const doubt = priceDoubt({ newOre: unitCostOre, oldOre, saleOre });
  const correct = input.ratta_bakat === true;
  return {
    kind: "inkopspris",
    params: { titleId: input.titel_id, unitCostOre, validFrom, correct },
    summary: correct
      ? `Rätta inköpspriset för ${name} till ${kr(unitCostOre)} för all försäljning hittills (öppna månader).`
      : `Nytt inköpspris för ${name}: ${kr(unitCostOre)} från ${validFrom}.`,
    preview: [
      `Titel: ${name}`,
      `Inköpspris nu: ${oldOre === null ? "saknas" : kr(oldOre)}`,
      `Nytt: ${kr(unitCostOre)}${correct ? " (rättar bakåt)" : ` från ${validFrom}`}`,
    ],
    warning: doubt ? priceDoubtText(doubt) : null,
  };
}

async function resolveCustomerPrice(
  viewer: Viewer,
  input: Extract<ProposalInput, { typ: "kundpris" }>,
): Promise<Resolved> {
  if (!isUuid(input.titel_id)) throw new ActionInputError("Okänd titel.");
  const name = await titleName(viewer, input.titel_id);
  const ore = input.kundpris_kr === null ? null : Math.round(input.kundpris_kr * 100);
  return {
    kind: "kundpris",
    params: { titleId: input.titel_id, customerPriceOre: ore },
    summary:
      ore === null
        ? `Ta bort pris mot kund för ${name}.`
        : `Sätt pris mot kund för ${name} till ${kr(ore)} (gäller prisperioden i dag).`,
    preview: [`Titel: ${name}`, `Pris mot kund: ${ore === null ? "inget" : kr(ore)}`],
  };
}

function resolveReminder(
  viewer: Viewer,
  input: Extract<ProposalInput, { typ: "paminnelse" }>,
  now: Date,
): Resolved {
  const text = input.text.trim();
  if (text.length < 2 || text.length > 300)
    throw new ActionInputError("Texten ska vara 2–300 tecken.");
  const due = localToInstant(input.datum, input.klockslag, viewer.organization.timezone);
  if (due.getTime() <= now.getTime()) throw new ActionInputError("Tiden har redan passerat.");
  const when = localText(due, viewer.organization.timezone);
  return {
    kind: "paminnelse",
    params: { text, dueAt: due.toISOString() },
    summary: `Påminnelse ${when}: ${text}`,
    preview: [`När: ${when}`, `Text: ${text}`],
  };
}

/** Skapar ett förslag. Kastar ActionInputError (till modellen) eller AuthorizationError. */
export async function proposeActionFor(
  viewer: Viewer,
  conversationId: string | null,
  input: ProposalInput,
  now: Date = new Date(),
): Promise<ActionProposal> {
  await requireRoleFor(viewer.user, viewer.organization.id, OPERATOR_ROLES);
  if (await isDemoFor(viewer.user, viewer.organization.id)) {
    throw new ActionInputError("Inga åtgärder i demon.");
  }
  const today = businessToday(now, viewer.organization.timezone);
  let resolved: Resolved;
  switch (input.typ) {
    case "testkop_markera":
    case "testkop_avmarkera":
      resolved = await resolveTestPurchases(viewer, input);
      break;
    case "inkopspris":
      resolved = await resolvePurchasePrice(viewer, input, today);
      break;
    case "kundpris":
      resolved = await resolveCustomerPrice(viewer, input);
      break;
    case "paminnelse":
      resolved = resolveReminder(viewer, input, now);
      break;
  }
  const params = { ...resolved.params, ...(resolved.warning ? { warning: resolved.warning } : {}) };
  const [row] = (await withUserDbFor(viewer.user, async (tx) =>
    Array.from(
      await tx.execute(sql`
        select private.propose_assistant_action(
          ${viewer.organization.id}::uuid,
          ${conversationId && isUuid(conversationId) ? conversationId : null}::uuid,
          ${resolved.kind},
          ${JSON.stringify(params)}::jsonb,
          ${resolved.summary.slice(0, 500)},
          ${JSON.stringify(resolved.preview)}::jsonb,
          ${ACTION_TTL_MINUTES}
        ) as id`),
    ),
  )) as Array<{ id: string }>;
  return {
    id: row!.id,
    kind: resolved.kind,
    summary: resolved.summary,
    preview: resolved.preview,
    expiresAt: new Date(now.getTime() + ACTION_TTL_MINUTES * 60_000).toISOString(),
    warning: resolved.warning ?? null,
  };
}

// ---------------------------------------------------------------------------
// Bekräfta och avbryt
// ---------------------------------------------------------------------------

export type ConfirmOutcome =
  | { readonly ok: true; readonly message: string }
  | {
      readonly ok: false;
      readonly reason: "not-found" | "expired" | "done" | "forbidden" | "warning" | "failed";
      readonly message: string;
    };

async function actionState(
  viewer: Viewer,
  id: string,
): Promise<{
  status: string;
  expired: boolean;
  params: Record<string, unknown>;
  mine: boolean;
} | null> {
  const rows = (await withUserDbFor(viewer.user, async (tx) =>
    Array.from(
      await tx.execute(sql`
        select status, (expires_at <= now()) as expired, params, (user_id = ${viewer.user.userId}::uuid) as mine
        from public.assistant_actions
        where organization_id = ${viewer.organization.id}::uuid and id = ${id}::uuid`),
    ),
  )) as Array<{ status: string; expired: boolean; params: Record<string, unknown>; mine: boolean }>;
  return rows[0] ?? null;
}

/**
 * Bekräftar och kör förslaget en gång. `acknowledged` krävs när förslaget har en varning
 * (t.ex. ett ovanligt inköpspris): första trycket visar varningen, det andra kör.
 */
export async function confirmActionFor(
  viewer: Viewer,
  id: string,
  options: { acknowledged?: boolean; now?: Date } = {},
): Promise<ConfirmOutcome> {
  if (!isUuid(id)) return { ok: false, reason: "not-found", message: "Förslaget finns inte." };
  try {
    await requireRoleFor(viewer.user, viewer.organization.id, OPERATOR_ROLES);
  } catch {
    return {
      ok: false,
      reason: "forbidden",
      message: "Bara ägare och admin kan bekräfta åtgärder.",
    };
  }
  const state = await actionState(viewer, id);
  if (!state || !state.mine)
    return { ok: false, reason: "not-found", message: "Förslaget finns inte." };
  if (state.status !== "proposed") {
    return { ok: false, reason: "done", message: "Förslaget är redan hanterat." };
  }
  if (state.expired) {
    return {
      ok: false,
      reason: "expired",
      message: "Förslaget har gått ut. Be assistenten om ett nytt.",
    };
  }
  const warning = typeof state.params.warning === "string" ? state.params.warning : null;
  if (warning && options.acknowledged !== true) {
    return { ok: false, reason: "warning", message: warning };
  }

  const claimed = (await withUserDbFor(viewer.user, async (tx) =>
    Array.from(await tx.execute(sql`select * from private.claim_assistant_action(${id}::uuid)`)),
  )) as Array<{
    id: string;
    kind: AssistantActionKind;
    params: Record<string, unknown>;
    summary: string;
  }>;
  const action = claimed[0];
  if (!action) {
    return { ok: false, reason: "done", message: "Förslaget är redan hanterat eller har gått ut." };
  }

  let ok = false;
  let message: string;
  let result: Record<string, unknown> = {};
  try {
    ({ ok, message, result } = await execute(
      viewer,
      action.kind,
      action.params,
      options.now ?? new Date(),
    ));
  } catch (error) {
    console.error("[assistent] åtgärden misslyckades:", error);
    ok = false;
    message =
      error instanceof Error && error.name !== "Error"
        ? error.message
        : "Åtgärden kunde inte köras.";
  }
  await withUserDbFor(viewer.user, (tx) =>
    tx.execute(sql`select private.finish_assistant_action(
      ${id}::uuid, ${ok}, ${JSON.stringify({ ...result, message })}::jsonb, ${ok ? null : message})`),
  );
  return ok ? { ok: true, message } : { ok: false, reason: "failed", message };
}

async function execute(
  viewer: Viewer,
  kind: AssistantActionKind,
  params: Record<string, unknown>,
  now: Date,
): Promise<{ ok: boolean; message: string; result: Record<string, unknown> }> {
  const orgId = viewer.organization.id;
  const today = businessToday(now, viewer.organization.timezone);
  switch (kind) {
    case "testkop_markera":
    case "testkop_avmarkera": {
      const ids = Array.isArray(params.orderIds) ? params.orderIds.map(String) : [];
      let done = 0;
      const failed: string[] = [];
      for (const orderId of ids) {
        try {
          await setTestPurchaseFor(viewer, orderId, kind === "testkop_markera");
          done++;
        } catch {
          failed.push(orderId);
        }
      }
      const verb = kind === "testkop_markera" ? "markerade som testköp" : "inte längre testköp";
      return {
        ok: failed.length === 0,
        message:
          failed.length === 0
            ? `${done} order ${verb}.`
            : `${done} av ${ids.length} order ${verb}; ${failed.length} gick inte.`,
        result: { done, failed },
      };
    }
    case "inkopspris": {
      const titleId = String(params.titleId);
      const unitCostOre = Number(params.unitCostOre);
      const r = params.correct
        ? await correctPurchasePriceFor(viewer.user, {
            organizationId: orgId,
            titleId,
            unitCostOre,
            today,
            confirmed: true,
          })
        : await addPurchasePriceFor(viewer.user, {
            organizationId: orgId,
            titleId,
            unitCostOre,
            validFrom: String(params.validFrom ?? today),
            confirmed: true,
          });
      return r.ok
        ? {
            ok: true,
            message: `Inköpspriset är sparat: ${kr(unitCostOre)}.`,
            result: { saved: true },
          }
        : { ok: false, message: r.error, result: {} };
    }
    case "kundpris": {
      const ore = params.customerPriceOre === null ? null : Number(params.customerPriceOre);
      const r = await setCustomerPriceFor(viewer.user, {
        organizationId: orgId,
        titleId: String(params.titleId),
        customerPriceOre: ore,
        today,
      });
      return r.ok
        ? {
            ok: true,
            message:
              ore === null ? "Pris mot kund är borttaget." : `Pris mot kund är sparat: ${kr(ore)}.`,
            result: {},
          }
        : { ok: false, message: r.error, result: {} };
    }
    case "paminnelse": {
      const text = String(params.text);
      const dueAt = new Date(String(params.dueAt));
      const [row] = (await withUserDbFor(viewer.user, async (tx) =>
        Array.from(
          await tx.execute(sql`
            insert into public.reminders (organization_id, user_id, text, due_at, source)
            values (${orgId}::uuid, ${viewer.user.userId}::uuid, ${text}, ${dueAt.toISOString()}::timestamptz, 'assistant')
            returning id::text as id`),
        ),
      )) as Array<{ id: string }>;
      return {
        ok: true,
        message: `Påminnelsen är sparad: ${localText(dueAt, viewer.organization.timezone)}.`,
        result: { reminderId: row?.id ?? null },
      };
    }
  }
}

/** Avbryter ett förslag (bara eget, bara medan det är föreslaget). */
export async function cancelActionFor(viewer: Viewer, id: string): Promise<boolean> {
  if (!isUuid(id)) return false;
  const rows = (await withUserDbFor(viewer.user, async (tx) =>
    Array.from(await tx.execute(sql`select private.cancel_assistant_action(${id}::uuid) as ok`)),
  )) as Array<{ ok: boolean }>;
  return rows[0]?.ok === true;
}

/**
 * Åtgärder i samtalet som avgjorts sedan `since` (utförda, misslyckade, avbrutna), som rader
 * till nästa fråga, så att modellen vet vad som hänt.
 */
export async function decidedActionsFor(
  viewer: Viewer,
  conversationId: string,
  since: Date | null,
): Promise<string[]> {
  if (!isUuid(conversationId)) return [];
  const rows = (await withUserDbFor(viewer.user, async (tx) =>
    Array.from(
      await tx.execute(sql`
        select summary, status, coalesce(result->>'message', error, '') as message
        from public.assistant_actions
        where organization_id = ${viewer.organization.id}::uuid
          and conversation_id = ${conversationId}::uuid
          and user_id = ${viewer.user.userId}::uuid
          and status in ('done', 'failed', 'cancelled')
          ${since ? sql`and decided_at > ${since.toISOString()}::timestamptz` : sql``}
        order by decided_at`),
    ),
  )) as Array<{ summary: string; status: string; message: string }>;
  const word: Record<string, string> = {
    done: "är utförd",
    failed: "misslyckades",
    cancelled: "avbröts",
  };
  return rows.map(
    (r) =>
      `Åtgärden "${r.summary}" ${word[r.status] ?? r.status}${r.message ? `: ${r.message}` : "."}`,
  );
}
