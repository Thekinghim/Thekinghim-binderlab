/**
 * Månadens SIE-fil mejlas av sig själv till en SIE-import för Fortnox.
 *
 * Ägaren skaffar en SIE-import ur Fortnox integrationsmarknad. Tjänsten ger en egen
 * e-postadress, och varje SIE-fil som mejlas dit blir ett verifikat i Fortnox. Adressen och
 * första månaden sparas under Ekonomi → Bokföring (bookkeeping_settings.sie_mail_to och
 * sie_mail_from). Det schemalagda jobbet (runBokforingForAll) anropar mailSieForMonth för
 * varje avslutad månad efter att paketet sparats.
 *
 * En månad mejlas EN gång. Ordningen är:
 *
 *   1. Raden i bookkeeping_packages tas med ett villkor (sie_mail_state is null → 'sending').
 *      Två körningar samtidigt: bara en får raden.
 *   2. Mejlet skickas. Med Resend högst tre försök direkt efter varandra med samma
 *      idempotency-nyckel (leverantören skickar då inte samma mejl två gånger); med en egen
 *      brevlåda (SMTP, smtp-mailer.ts) ett försök.
 *   3. Raden sätts till 'sent' och månaden markeras som skickad (bookkeeping_months), så att
 *      paketet inte ändras mer och "Ändrad sedan den skickades" visas om siffrorna ändras.
 *      Månaden stängs i samma transaktion, som när den markeras som skickad för hand
 *      (closeMonthIfDoneAsJobTx).
 *
 * Går steg 2 fel står raden som 'failed' med felet. Avbryts körningen mellan 2 och 3 står den
 * kvar som 'sending': då är det oklart om filen kom fram. I båda fallen skickas INGET igen av
 * sig själv (ett verifikat som bokförs två gånger är värre än ett som dröjer): ägaren trycker
 * "Skicka igen" efter att ha tittat i Fortnox (sendSieNowFor).
 *
 * Mejlas inte: månader före startmånaden, preliminära paket (kostnader saknas), månader utan
 * verifikation, månader som redan markerats som skickade för hand, och paket vars underlag
 * har ändrats sedan de sparades (nästa körning sparar först ett nytt).
 *
 * Skriver som systemrollen (getServiceDb): bara servern rör bookkeeping_packages.
 */

import "server-only";

import { and, eq, sql } from "drizzle-orm";

import { getServiceDb, type Db } from "@/db/client";
import * as s from "@/db/schema";
import type { IsoDate, IsoMonth } from "@/domain";
import { monthText } from "@/reports";
import { requireRoleFor } from "@/server/access";
import type { Viewer } from "@/server/data/core/loaders";
import { OPERATOR_ROLES } from "@/server/data/core/types";
import { mailCanSend, MAIL_OFF_TEXT } from "@/server/mail/can-send";
import { getMailer, type Mailer } from "@/server/mail/report-mailer";
import { sieSmtpConfig, SmtpMailer } from "@/server/mail/smtp-mailer";
import { closeMonthIfDoneAsJobTx } from "@/server/periods/service";

import {
  BokforingError,
  packageSource,
  preliminaryReason,
  readSieMail,
  readSieStates,
  toSnapshot,
  type OrgRef,
  type PackageSource,
} from "./service";
import { buildSieFile, monthVerification } from "./sie";
import { packageFingerprint } from "./stored";

export type SieMailOutcome =
  /** Ingen adress sparad. */
  | "off"
  /** Månaden ligger före startmånaden. */
  | "before-start"
  /** Inget sparat paket, eller underlaget har ändrats sedan det sparades. */
  | "not-ready"
  /** Paketet är preliminärt (kostnader saknas). */
  | "preliminary"
  /** Månaden har ingen verifikation. */
  | "no-voucher"
  /** Markerad som skickad för hand: filen mejlas inte också. */
  | "marked-sent"
  /** Redan mejlad. */
  | "already"
  /** Ett tidigare utskick gick fel eller avbröts: väntar på "Skicka igen". */
  | "needs-retry"
  /** E-post är inte påslagen i den här miljön. */
  | "mail-off"
  | "sent"
  | "failed";

export interface SieMailResult {
  readonly outcome: SieMailOutcome;
  readonly to?: string;
  readonly message?: string;
}

export interface SieMailDeps {
  readonly db?: Db;
  readonly mailer?: Mailer;
  /**
   * Försök per utskick. Standard 3 med Resend (samma idempotency-nyckel, så att samma mejl
   * inte skickas två gånger) och 1 annars: SMTP har ingen sådan nyckel.
   */
  readonly attempts?: number;
}

/**
 * Kan SIE-filen mejlas härifrån? Ja med en egen brevlåda (SIE_SMTP_USER och
 * SIE_SMTP_PASSWORD, t.ex. Gmail med applösenord) eller när appens vanliga e-post fungerar.
 */
export function sieMailCanSend(env: Readonly<Record<string, string | undefined>> = process.env) {
  return sieSmtpConfig(env) !== null || mailCanSend(env);
}

/** Brevlådan för SIE-filen: den egna SMTP-brevlådan om den är inställd, annars appens. */
function sieMailer(): Mailer | null {
  const smtp = sieSmtpConfig();
  if (smtp) return new SmtpMailer(smtp);
  return mailCanSend() ? getMailer() : null;
}

const capital = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

/** Filnamnet på bilagan: samma som i månadspaketet. */
export function sieFileName(month: string): string {
  return `verifikation-${month}.si`;
}

/** SIE 4I-filen för månaden, samma som i månadspaketet. */
export function sieBytes(org: OrgRef, src: PackageSource, today: IsoDate): Uint8Array {
  return buildSieFile({
    company: org.name,
    orgNumber: src.settings.orgNumber,
    fiscalYear: src.fiscalYear,
    plan: src.settings.plan,
    verifications: [
      monthVerification(src.book, src.settings.plan, src.settings.series, src.number),
    ],
    generatedOn: today,
  });
}

function mailText(org: OrgRef, month: string): { subject: string; text: string; html: string } {
  const subject = `SIE ${org.name} ${month}`;
  const text =
    `${capital(monthText(month))}: verifikation från Binderlab (${org.name}).\r\n` +
    `Bilagan ${sieFileName(month)} är en SIE 4-fil för import.\r\n`;
  const esc = (v: string) =>
    v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return {
    subject,
    text,
    html: `<p>${esc(capital(monthText(month)))}: verifikation från Binderlab (${esc(org.name)}).</p><p>Bilagan ${esc(sieFileName(month))} är en SIE 4-fil för import.</p>`,
  };
}

const errorText = (error: unknown) =>
  (error instanceof Error ? error.message : "Okänt fel.").slice(0, 300);

/**
 * Mejlar månadens SIE-fil om allt är klart och den inte redan är mejlad. Kastar inte för
 * utskicksfel (de sparas på raden); kastar bara för fel i databasen.
 */
export async function mailSieForMonth(
  org: OrgRef,
  month: string,
  today: IsoDate,
  deps: SieMailDeps = {},
): Promise<SieMailResult> {
  const db = deps.db ?? getServiceDb();
  const monthDate = `${month}-01`;
  if (month >= today.slice(0, 7)) return { outcome: "not-ready" };

  const read = await db.transaction(async (tx) => {
    const settings = await readSieMail(tx, org.id);
    if (!settings.to || !settings.fromMonth) return { settings, src: null, row: null, state: null };
    if (month < settings.fromMonth) return { settings, src: null, row: null, state: null };
    const [row] = await tx
      .select()
      .from(s.bookkeepingPackages)
      .where(
        and(
          eq(s.bookkeepingPackages.organizationId, org.id),
          eq(s.bookkeepingPackages.month, monthDate),
        ),
      );
    const src = await packageSource(tx, org, month, today);
    const state = (await readSieStates(tx, org.id)).get(month)?.state ?? null;
    return { settings, src, row: row ?? null, state };
  });
  const { settings, src, row, state } = read;
  const to = settings.to;
  if (!to || !settings.fromMonth) return { outcome: "off" };
  if (month < settings.fromMonth) return { outcome: "before-start" };
  if (!row || !src) return { outcome: "not-ready" };
  if (state === "sent") return { outcome: "already" };
  if (state) return { outcome: "needs-retry" };
  if (src.sentAt) return { outcome: "marked-sent" };
  if (row.status !== "final" || preliminaryReason(src.book)) return { outcome: "preliminary" };
  const fingerprint = packageFingerprint(org, src);
  if (row.fingerprint !== fingerprint) return { outcome: "not-ready" };
  const verification = monthVerification(
    src.book,
    src.settings.plan,
    src.settings.series,
    src.number,
  );
  if (verification.rows.length === 0) return { outcome: "no-voucher" };

  // Kan inget skickas härifrån tas raden inte: nästa körning provar igen.
  let mailer: Mailer;
  try {
    const found = deps.mailer ?? sieMailer();
    if (!found) return { outcome: "mail-off", message: MAIL_OFF_TEXT };
    mailer = found;
  } catch (error) {
    return { outcome: "mail-off", message: errorText(error) };
  }
  const bytes = sieBytes(org, src, today);

  // 1. Ta raden. Samma underlag som lästes ovan, och ingen annan har hunnit före.
  const claimed = Array.from(
    await db.execute(sql`
      update public.bookkeeping_packages
      set sie_mail_state = 'sending', sie_mail_at = now(), sie_mail_to = ${to},
          sie_mail_error = null
      where id = ${row.id}::uuid and organization_id = ${org.id}::uuid
        and sie_mail_state is null and fingerprint = ${fingerprint}
      returning id`),
  );
  if (claimed.length === 0) return { outcome: "already" };

  // 2. Skicka. Samma nyckel i alla försök: leverantören skickar inte samma mejl två gånger.
  const mail = mailText(org, month);
  const attempts = Math.max(1, deps.attempts ?? (mailer.kind === "resend" ? 3 : 1));
  let failure: unknown = null;
  let delivered = false;
  for (let i = 0; i < attempts && !delivered; i++) {
    try {
      await mailer.send({
        to,
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
        attachments: [
          { filename: sieFileName(month), contentType: "application/octet-stream", content: bytes },
        ],
        idempotencyKey: `bokforing-sie:${org.id}:${month}:${row.id}:${fingerprint.slice(0, 16)}`,
        tags: { kind: "bokforing_sie", month },
      });
      delivered = true;
    } catch (error) {
      failure = error;
    }
  }
  if (!delivered) {
    const message = errorText(failure);
    console.error("bokforing: SIE-filen kunde inte mejlas", org.id, month, message);
    await db.execute(sql`
      update public.bookkeeping_packages
      set sie_mail_state = 'failed', sie_mail_error = ${message}
      where id = ${row.id}::uuid and sie_mail_state = 'sending'`);
    return { outcome: "failed", to, message };
  }

  // 3. Mejlad: raden är klar, månaden står som skickad med dagens siffror och stängs (som
  // "markera som skickad" för hand): det som bokhållaren fått ändras inte sedan.
  const snapshot = JSON.stringify(toSnapshot(src.book));
  await db.transaction(async (tx) => {
    await tx.execute(sql`
      update public.bookkeeping_packages
      set sie_mail_state = 'sent', sie_mail_at = now(), sie_mail_error = null
      where id = ${row.id}::uuid and sie_mail_state = 'sending'`);
    await tx.execute(sql`
      insert into public.bookkeeping_months (organization_id, month, sent_at, snapshot)
      values (${org.id}::uuid, ${monthDate}::date, now(), ${snapshot}::jsonb)
      on conflict (organization_id, month) do update set
        sent_at = excluded.sent_at,
        snapshot = case when bookkeeping_months.sent_at is null
                        then excluded.snapshot else bookkeeping_months.snapshot end`);
    // I en savepoint: går stängningen fel står mejlet ändå som skickat (det har kommit fram),
    // och nattens körning (closeDoneMonthsForAll) försöker stänga igen.
    try {
      await tx.transaction((sp) =>
        closeMonthIfDoneAsJobTx(sp, {
          organizationId: org.id,
          month: month as IsoMonth,
          trigger: "bookkeeping_sent",
          today,
        }),
      );
    } catch (error) {
      console.error("bokforing: månaden kunde inte stängas efter SIE-mejlet", org.id, month, error);
    }
  });
  return { outcome: "sent", to };
}

const OUTCOME_TEXT: Record<Exclude<SieMailOutcome, "sent" | "failed">, string> = {
  off: "Ingen adress är sparad.",
  "before-start": "Månaden ligger före den första månaden som mejlas.",
  "not-ready": "Månadens paket är inte sparat än. Prova igen om en stund.",
  preliminary: "Kostnaderna är inte klara, så filen skickas inte än.",
  "no-voucher": "Månaden har inget att bokföra.",
  "marked-sent": "Månaden är redan markerad som skickad. Ångra det först om filen ska mejlas.",
  already: "Filen är redan mejlad.",
  "needs-retry": "Ett tidigare utskick väntar på Skicka igen.",
  "mail-off": `${MAIL_OFF_TEXT}.`,
};

/**
 * "Skicka nu" och "Skicka igen" (ägare och admin): mejlar månadens fil direkt i stället för
 * att vänta på nattens körning. Ett utskick som gick fel eller avbröts släpps först, så att
 * det går att skicka igen: ägaren har då själv sett efter i Fortnox att verifikatet saknas.
 * En fil som är mejlad skickas aldrig igen härifrån.
 */
export async function sendSieNowFor(
  viewer: Viewer,
  month: string,
  today: IsoDate,
  deps: SieMailDeps & {
    /** Sparar månadens paket först (ensureStoredPackage). */
    readonly ensure: (org: OrgRef, month: string, today: IsoDate) => Promise<unknown>;
  },
): Promise<{ to: string }> {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new BokforingError("Ogiltig månad.");
  await requireRoleFor(viewer.user, viewer.organization.id, OPERATOR_ROLES);
  const db = deps.db ?? getServiceDb();
  const org = viewer.organization;
  // Utan adress, eller före startmånaden, görs ingenting (inte heller ett sparat paket).
  const settings = await db.transaction((tx) => readSieMail(tx, org.id));
  if (!settings.to || !settings.fromMonth) throw new BokforingError(OUTCOME_TEXT.off);
  if (month < settings.fromMonth) throw new BokforingError(OUTCOME_TEXT["before-start"]);
  if (month >= today.slice(0, 7)) throw new BokforingError("Månaden är inte slut.");
  await deps.ensure(org, month, today);
  await db.execute(sql`
    update public.bookkeeping_packages
    set sie_mail_state = null, sie_mail_error = null
    where organization_id = ${org.id}::uuid and month = ${`${month}-01`}::date
      and sie_mail_state in ('sending', 'failed')`);
  const r = await mailSieForMonth(org, month, today, deps);
  if (r.outcome === "sent") return { to: r.to! };
  if (r.outcome === "failed") {
    throw new BokforingError(`Filen kunde inte mejlas: ${r.message ?? "okänt fel"}`);
  }
  throw new BokforingError(OUTCOME_TEXT[r.outcome]);
}
