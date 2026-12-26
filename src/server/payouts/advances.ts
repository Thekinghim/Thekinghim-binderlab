/**
 * Partnerns utlägg (partnern har betalt något åt företaget, t.ex. swishat en kund) och
 * pengar partnern behöver senast en dag. En minneslista med betalningar: raderna räknas
 * aldrig in i försäljning, vinst eller fördelningen av Nayax-utbetalningarna.
 *
 * Ägare och admin, under RLS (partner_advances, 20270121000000_partner_utlagg.sql).
 */

import "server-only";

import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";

import type { Tx } from "@/db/client";
import * as s from "@/db/schema";
import type { PartnerAdvanceKind } from "@/db/schema/utbetalning";
import { requireRoleFor, withUserDbFor } from "@/server/access";
import { businessToday, type Viewer } from "@/server/data/core/loaders";
import { OPERATOR_ROLES } from "@/server/data/core/types";

import { PayoutError } from "./pay";

export interface AdvanceRow {
  readonly id: string;
  readonly kind: PartnerAdvanceKind;
  readonly title: string;
  readonly note: string | null;
  readonly amountOre: number;
  /** Övre gränsen när beloppet är ett spann (bara 'request'). */
  readonly amountMaxOre: number | null;
  readonly happenedOn: string;
  readonly dueOn: string | null;
  readonly paidOre: number;
  readonly paidOn: string | null;
}

/** Högsta beloppet (10 000 000 kr), som i databasen allt under dess gräns. */
const MAX_ORE = 1_000_000_000;
const ISO = /^\d{4}-\d{2}-\d{2}$/;

function validDate(v: string): boolean {
  const d = new Date(`${v}T00:00:00Z`);
  return ISO.test(v) && !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

async function asOperator<T>(viewer: Viewer, fn: (tx: Tx) => Promise<T>): Promise<T> {
  await requireRoleFor(viewer.user, viewer.organization.id, OPERATOR_ROLES);
  return withUserDbFor(viewer.user, fn);
}

export async function loadAdvancesFor(
  viewer: Viewer,
): Promise<{ partnerName: string | null; rows: AdvanceRow[] }> {
  const orgId = viewer.organization.id;
  return asOperator(viewer, async (tx) => {
    const a = s.partnerAdvances;
    const rows = await tx
      .select({
        id: a.id,
        kind: a.kind,
        title: a.title,
        note: a.note,
        amountOre: a.amountOre,
        amountMaxOre: a.amountMaxOre,
        happenedOn: a.happenedOn,
        dueOn: a.dueOn,
        paidOre: a.paidOre,
        paidOn: a.paidOn,
      })
      .from(a)
      .where(and(eq(a.organizationId, orgId), isNull(a.archivedAt)))
      // De obetalda först: gränsen på 200 rader får aldrig gömma en skuld.
      .orderBy(asc(sql`${a.paidOre} >= ${a.amountOre}`), desc(a.happenedOn), desc(a.createdAt))
      .limit(200);
    const [partner] = await tx
      .select({ name: s.partnerAgreements.partnerName })
      .from(s.partnerAgreements)
      .where(
        and(eq(s.partnerAgreements.organizationId, orgId), isNull(s.partnerAgreements.archivedAt)),
      )
      .orderBy(desc(s.partnerAgreements.validFrom))
      .limit(1);
    return { partnerName: partner?.name ?? null, rows };
  });
}

export async function addAdvanceFor(
  viewer: Viewer,
  input: {
    readonly kind: PartnerAdvanceKind;
    readonly title: string;
    readonly note?: string | null;
    readonly amountOre: number;
    readonly amountMaxOre?: number | null;
    readonly happenedOn: string;
    readonly dueOn?: string | null;
  },
): Promise<string> {
  const title = input.title.trim();
  if (title.length < 1 || title.length > 200) throw new PayoutError("Skriv vad det gäller.");
  const max = input.kind === "request" ? (input.amountMaxOre ?? null) : null;
  for (const v of max === null ? [input.amountOre] : [input.amountOre, max]) {
    if (!Number.isSafeInteger(v) || v <= 0 || v > MAX_ORE) {
      throw new PayoutError("Skriv ett belopp över 0 kr.");
    }
  }
  if (max !== null && max < input.amountOre) {
    throw new PayoutError("Det högsta beloppet är lägre än det lägsta.");
  }
  const dueOn = input.dueOn ?? null;
  if (!validDate(input.happenedOn) || (dueOn !== null && !validDate(dueOn))) {
    throw new PayoutError("Välj ett datum.");
  }
  const orgId = viewer.organization.id;
  return asOperator(viewer, async (tx) => {
    const [row] = await tx
      .insert(s.partnerAdvances)
      .values({
        organizationId: orgId,
        kind: input.kind,
        title,
        note: input.note?.trim() || null,
        amountOre: input.amountOre,
        amountMaxOre: max === input.amountOre ? null : max,
        happenedOn: input.happenedOn,
        dueOn,
      })
      .returning({ id: s.partnerAdvances.id });
    return row!.id;
  });
}

/** Raden, låst så att två betalningar samtidigt inte skriver över varandra. */
async function lockedRow(tx: Tx, orgId: string, id: string) {
  const a = s.partnerAdvances;
  const [row] = await tx
    .select()
    .from(a)
    .where(and(eq(a.organizationId, orgId), eq(a.id, id), isNull(a.archivedAt)))
    .for("update");
  if (!row) throw new PayoutError("Raden finns inte längre. Ladda om sidan.");
  return row;
}

/** Lägger till en betalning på raden (en del eller allt). */
export async function payAdvanceFor(
  viewer: Viewer,
  input: { readonly id: string; readonly amountOre: number; readonly paidOn: string },
  now: Date = new Date(),
): Promise<void> {
  if (!Number.isSafeInteger(input.amountOre) || input.amountOre <= 0) {
    throw new PayoutError("Skriv ett belopp över 0 kr.");
  }
  if (!validDate(input.paidOn)) throw new PayoutError("Välj dagen du betalade.");
  if (input.paidOn > businessToday(now, viewer.organization.timezone)) {
    throw new PayoutError("Dagen har inte varit än.");
  }
  await asOperator(viewer, async (tx) => {
    const row = await lockedRow(tx, viewer.organization.id, input.id);
    const paid = row.paidOre + input.amountOre;
    if (paid > (row.amountMaxOre ?? row.amountOre)) {
      throw new PayoutError("Beloppet är mer än det som är kvar.");
    }
    await tx
      .update(s.partnerAdvances)
      .set({ paidOre: paid, paidOn: input.paidOn })
      .where(eq(s.partnerAdvances.id, row.id));
  });
}

export async function undoAdvancePaymentFor(
  viewer: Viewer,
  input: { readonly id: string; readonly amountOre: number },
): Promise<void> {
  await asOperator(viewer, async (tx) => {
    const row = await lockedRow(tx, viewer.organization.id, input.id);
    if (
      !Number.isSafeInteger(input.amountOre) ||
      input.amountOre <= 0 ||
      input.amountOre > row.paidOre
    ) {
      throw new PayoutError("Betalningen är redan ångrad.");
    }
    const paid = row.paidOre - input.amountOre;
    await tx
      .update(s.partnerAdvances)
      .set({ paidOre: paid, paidOn: paid === 0 ? null : row.paidOn })
      .where(eq(s.partnerAdvances.id, row.id));
  });
}

export async function archiveAdvanceFor(
  viewer: Viewer,
  id: string,
  now: Date = new Date(),
): Promise<void> {
  await asOperator(viewer, async (tx) => {
    const row = await lockedRow(tx, viewer.organization.id, id);
    await tx
      .update(s.partnerAdvances)
      .set({ archivedAt: now })
      .where(eq(s.partnerAdvances.id, row.id));
  });
}
