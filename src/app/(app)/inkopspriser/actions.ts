"use server";

/**
 * Server actions för Inköpspriser. Tunna omslag: organisationen är alltid den aktiva
 * (läses på servern, aldrig från klienten), rollen kontrolleras mot databasen i
 * addPurchasePriceFor och allt körs under RLS. Ändringen loggas i audit_log av triggern
 * och slår igenom direkt på Hem, Att göra, Lönsamhet och här (revalidateAppData).
 */

import { revalidatePath } from "next/cache";

import type { ActionResult } from "@/server/auth/flows";
import {
  loadDomainInput,
  loadOptionalContext,
  loadPeriod,
  revalidateSettlementData,
} from "@/server/data/core";
import {
  recomputeTargetsFor,
  runCustomerTargetsAfterChange,
  saveTargetSettingFor,
  TargetError,
} from "@/server/purchasing/customer-target";
import { getActiveOrganization, getSessionUser } from "@/server/session";

import {
  addPurchasePriceFor,
  correctPurchasePriceFor,
  setCustomerPriceFor,
  setOwnProductFor,
  type AddPriceOutcome,
  type CorrectPriceOutcome,
} from "./_lib/data";
import { MAX_UNIT_COST_ORE, PRICE_MESSAGES } from "./_lib/model";
import type { PriceDoubtResult } from "./_lib/price-check";
import { splitWithPrice, type PerOrderSplit } from "./_lib/price-economics";

/** Lägger till (eller ersätter samma dag) ett inköpspris för en titel. Ägare och admin. */
export async function addPurchasePrice(input: {
  titleId: string;
  unitCostOre: number;
  /** Pris mot kund (öre), null = inget. Utelämnat = rör det inte. */
  customerPriceOre?: number | null;
  validFrom: string;
  note?: string;
  /** true = användaren har sett varningen om ett konstigt pris och sparar ändå. */
  confirmed?: boolean;
}): Promise<ActionResult<AddPriceOutcome> | PriceDoubtResult> {
  const organization = await getActiveOrganization();
  if (!organization) return { ok: false, error: PRICE_MESSAGES.forbidden };
  const user = await getSessionUser();
  const result = await addPurchasePriceFor(user, {
    organizationId: organization.id,
    titleId: String(input?.titleId ?? ""),
    unitCostOre: Number(input?.unitCostOre),
    customerPriceOre: customerPriceOf(input?.customerPriceOre),
    validFrom: String(input?.validFrom ?? ""),
    note: typeof input?.note === "string" ? input.note : undefined,
    // Formulären går alltid genom rimlighetskollen (price-check.ts).
    confirmed: input?.confirmed === true,
  });
  if (result.ok) {
    // Målandelen: nytt inköpspris → pris mot kund räknas om (gör inget när den är av).
    if (user) {
      await runCustomerTargetsAfterChange(user, organization.id, [String(input?.titleId ?? "")]);
    }
    await revalidateSettlementData();
  }
  return result;
}

/**
 * "Rätta priset": priset gäller all försäljning hittills (nuvarande och äldre prisperioder),
 * i en transaktion. Dagens datum läses på servern i organisationens tidszon. Ägare och admin.
 */
export async function correctPurchasePrice(input: {
  titleId: string;
  unitCostOre: number;
  /** Pris mot kund (öre) på perioden som gäller i dag, null = inget. Utelämnat = rör det inte. */
  customerPriceOre?: number | null;
  note?: string;
  /** true = användaren har sett varningen om ett konstigt pris och sparar ändå. */
  confirmed?: boolean;
}): Promise<ActionResult<CorrectPriceOutcome> | PriceDoubtResult> {
  const ctx = await loadOptionalContext();
  if (!ctx) return { ok: false, error: PRICE_MESSAGES.forbidden };
  const user = await getSessionUser();
  const result = await correctPurchasePriceFor(user, {
    organizationId: ctx.organization.id,
    titleId: String(input?.titleId ?? ""),
    unitCostOre: Number(input?.unitCostOre),
    customerPriceOre: customerPriceOf(input?.customerPriceOre),
    note: typeof input?.note === "string" ? input.note : undefined,
    today: ctx.today,
    confirmed: input?.confirmed === true,
  });
  if (result.ok) {
    if (user) {
      await runCustomerTargetsAfterChange(user, ctx.organization.id, [
        String(input?.titleId ?? ""),
      ]);
    }
    await revalidateSettlementData();
  }
  return result;
}

/** Klientens pris mot kund: ett tal, null (ta bort) eller utelämnat (rör inte). */
function customerPriceOf(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  return value === null ? null : Number(value);
}

/**
 * Pris mot kund för titeln, på prisperioden som gäller i dag (null = ta bort). Rör inte
 * inköpspriset. Butikens andel vid vinstdelning räknas på pris mot kund från
 * CUSTOMER_PRICE_SHARE_FROM (src/domain/profit-split.ts), så andelar, avräkningar och vår
 * del läses om som efter ett ändrat inköpspris. Ägare och admin.
 */
export async function setCustomerPrice(input: {
  titleId: string;
  customerPriceOre: number | null;
}): Promise<ActionResult<{ customerPriceOre: number | null }>> {
  const ctx = await loadOptionalContext();
  if (!ctx) return { ok: false, error: PRICE_MESSAGES.forbidden };
  const result = await setCustomerPriceFor(await getSessionUser(), {
    organizationId: ctx.organization.id,
    titleId: String(input?.titleId ?? ""),
    customerPriceOre:
      input?.customerPriceOre === null || input?.customerPriceOre === undefined
        ? null
        : Number(input.customerPriceOre),
    today: ctx.today,
  });
  if (result.ok) {
    revalidatePath("/inkopspriser");
    await revalidateSettlementData();
  }
  return result;
}

/** "Egen produkt" på eller av för en titel (vi packar den själva). Ägare och admin. */
export async function setOwnProduct(input: {
  titleId: string;
  ownProduct: boolean;
}): Promise<ActionResult<{ ownProduct: boolean }>> {
  const organization = await getActiveOrganization();
  if (!organization) return { ok: false, error: PRICE_MESSAGES.forbidden };
  const result = await setOwnProductFor(await getSessionUser(), {
    organizationId: organization.id,
    titleId: String(input?.titleId ?? ""),
    ownProduct: input?.ownProduct === true,
  });
  if (result.ok) await revalidateSettlementData();
  return result;
}

/**
 * Förhandsvisning: kvar per order (före butikens andel, andelen och vår del) för titeln i
 * sidans period och filter om det nya priset gällt all försäljning. Bara läsning; samma
 * titleEconomics som tabellen. `query` är sidans searchParams (period, ?butik=, ?automat=).
 */
export async function previewPriceSplit(input: {
  titleId: string;
  unitCostOre: number;
  /** Inskrivet pris mot kund (null = inget); utelämnat = det sparade. */
  customerPriceOre?: number | null;
  query: string;
}): Promise<ActionResult<PerOrderSplit>> {
  const ctx = await loadOptionalContext();
  if (!ctx || !ctx.canEdit) return { ok: false, error: PRICE_MESSAGES.forbidden };
  const unitCostOre = Number(input?.unitCostOre);
  const titleId = String(input?.titleId ?? "");
  if (!Number.isSafeInteger(unitCostOre) || unitCostOre < 0 || unitCostOre > MAX_UNIT_COST_ORE) {
    return { ok: false, error: PRICE_MESSAGES.invalid };
  }
  const rawCustomer = input?.customerPriceOre;
  const customerPriceOre =
    rawCustomer === undefined || rawCustomer === null ? rawCustomer : Number(rawCustomer);
  if (
    typeof customerPriceOre === "number" &&
    (!Number.isSafeInteger(customerPriceOre) ||
      customerPriceOre < 0 ||
      customerPriceOre > MAX_UNIT_COST_ORE)
  ) {
    return { ok: false, error: PRICE_MESSAGES.invalid };
  }
  try {
    const period = await loadPeriod(new URLSearchParams(String(input?.query ?? "")));
    const domain = await loadDomainInput({ period: period.period, ...period.scope });
    if (!domain.titles.some((t) => t.id === titleId)) {
      return { ok: false, error: PRICE_MESSAGES.titleMissing };
    }
    return {
      ok: true,
      data: splitWithPrice(domain.current, titleId, unitCostOre, customerPriceOre),
    };
  } catch {
    return { ok: false, error: PRICE_MESSAGES.invalid };
  }
}

/** Svaret efter "Räkna om nu" och inställningen: hur många titlar som fick nytt pris mot kund. */
export interface TargetActionResult {
  readonly changed: number;
  readonly failed: number;
}

/** Målandelen på eller av, och andelen (bp). Ägare och admin. Räknar om direkt när den är på. */
export async function saveStoreTarget(input: {
  enabled: boolean;
  targetBp: number;
}): Promise<ActionResult<TargetActionResult>> {
  const organization = await getActiveOrganization();
  if (!organization) return { ok: false, error: PRICE_MESSAGES.forbidden };
  try {
    const user = await getSessionUser();
    if (!user) return { ok: false, error: PRICE_MESSAGES.forbidden };
    const run = await saveTargetSettingFor(user, organization.id, {
      enabled: input?.enabled === true,
      targetBp: Number(input?.targetBp),
    });
    revalidatePath("/inkopspriser");
    await revalidateSettlementData();
    return { ok: true, data: { changed: run.changed.length, failed: run.failed.length } };
  } catch (error) {
    if (error instanceof TargetError) return { ok: false, error: error.message };
    return { ok: false, error: PRICE_MESSAGES.forbidden };
  }
}

/** "Räkna om nu": pris mot kund för alla titlar enligt målandelen. Ägare och admin. */
export async function recomputeStoreTarget(): Promise<ActionResult<TargetActionResult>> {
  const organization = await getActiveOrganization();
  if (!organization) return { ok: false, error: PRICE_MESSAGES.forbidden };
  try {
    const user = await getSessionUser();
    if (!user) return { ok: false, error: PRICE_MESSAGES.forbidden };
    const run = await recomputeTargetsFor(user, organization.id);
    revalidatePath("/inkopspriser");
    await revalidateSettlementData();
    return { ok: true, data: { changed: run.changed.length, failed: run.failed.length } };
  } catch {
    return { ok: false, error: PRICE_MESSAGES.forbidden };
  }
}
