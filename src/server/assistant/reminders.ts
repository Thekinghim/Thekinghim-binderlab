/**
 * Påminnelser (tabellen reminders, 20270102000100_assistent_v2.sql): skapas när användaren
 * bekräftar en påminnelse som assistenten föreslog. Visas i Att göra från due_at (som en punkt
 * med nyckeln reminder:<id>) och skickas som push när tiden passerats, i samma
 * 5-minuterstick som säljnotiserna (src/server/sales-push/job.ts).
 */

import "server-only";

import { sql } from "drizzle-orm";

import type { TodoItem } from "@/analytics/todos/types";
import type { Db, Tx } from "@/db/client";
import { getPushSender, type PushPayload, type PushSender } from "@/server/notify/push";

export interface DueReminder {
  readonly id: string;
  readonly text: string;
  readonly dueAt: Date;
}

/** Användarens egna påminnelser som har passerat och inte är klara (under RLS). */
export async function queryDueReminders(
  tx: Tx,
  organizationId: string,
  userId: string,
  now: Date,
): Promise<DueReminder[]> {
  const rows = Array.from(
    await tx.execute(sql`
      select id::text as id, text, due_at
      from public.reminders
      where organization_id = ${organizationId}::uuid
        and user_id = ${userId}::uuid
        and done_at is null
        and due_at <= ${now.toISOString()}::timestamptz
      order by due_at
      limit 20`),
  ) as Array<{ id: string; text: string; due_at: Date | string }>;
  return rows.map((r) => ({ id: r.id, text: r.text, dueAt: new Date(r.due_at) }));
}

function localTime(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(at);
}

/** Påminnelserna som punkter i Att göra (överst, "gör i dag"). */
export function reminderTodos(reminders: readonly DueReminder[], timeZone: string): TodoItem[] {
  return reminders.map((r) => ({
    key: `reminder:${r.id}`,
    fingerprint: r.dueAt.toISOString(),
    kind: "reminder",
    level: "now",
    urgency: 3_000_000_000_000,
    atStakeOre: null,
    daysLeft: null,
    title: r.text,
    detail: `Påminnelse ${localTime(r.dueAt, timeZone)}.`,
    evidence: {
      rule: "En påminnelse du bad assistenten om.",
      period: null,
      orderIds: [],
      dates: [],
      titleIds: [],
      machineIds: [],
      storeIds: [],
      recipientIds: [],
      figures: [],
    },
    link: "/att-gora",
  }));
}

/** En påminnelse som ska pushas (systemets jobb, utan RLS). */
export interface ReminderToPush {
  readonly id: string;
  readonly organizationId: string;
  readonly userId: string;
  readonly text: string;
}

/**
 * Tar påminnelser vars tid passerat och som inte pushats än (en gång: notified_at sätts i
 * samma sats). Körs som systemet i 5-minutersticket.
 */
export async function claimRemindersToPush(tx: Tx, now: Date): Promise<ReminderToPush[]> {
  const rows = Array.from(
    await tx.execute(sql`
      update public.reminders r
         set notified_at = ${now.toISOString()}::timestamptz
       where r.id in (
         select id from public.reminders
          where done_at is null and notified_at is null
            and due_at <= ${now.toISOString()}::timestamptz
            and due_at > ${new Date(now.getTime() - 24 * 3_600_000).toISOString()}::timestamptz
          order by due_at
          limit 50
          for update skip locked)
      returning r.id::text as id, r.organization_id::text as organization_id,
                r.user_id::text as user_id, r.text`),
  ) as Array<{ id: string; organization_id: string; user_id: string; text: string }>;
  return rows.map((r) => ({
    id: r.id,
    organizationId: r.organization_id,
    userId: r.user_id,
    text: r.text,
  }));
}

/**
 * Pushar påminnelser vars tid passerat (5-minutersticket, /api/cron/awish). Varje påminnelse
 * tas en gång (notified_at). Utan push-adapter görs ingenting. Kastar aldrig: anroparen loggar.
 */
export async function runReminderPushes(
  db: Db,
  options: { readonly now?: Date; readonly sender?: PushSender | null } = {},
): Promise<{ readonly sent: number; readonly reminders: number }> {
  const now = options.now ?? new Date();
  const sender = options.sender === undefined ? await getPushSender() : options.sender;
  if (!sender) return { sent: 0, reminders: 0 };
  const due = await db.transaction((tx) => claimRemindersToPush(tx, now));
  let sent = 0;
  for (const r of due) {
    const devices = Array.from(
      await db.execute(
        sql`select endpoint, p256dh, auth_secret as auth
            from public.push_subscriptions
            where organization_id = ${r.organizationId}::uuid and user_id = ${r.userId}::uuid
              and disabled_at is null`,
      ),
    ) as unknown as { endpoint: string; p256dh: string; auth: string }[];
    const payload: PushPayload = {
      title: "Påminnelse",
      body: r.text.slice(0, 180),
      url: "/att-gora",
      tag: `reminder-${r.id}`,
      severity: "info",
    };
    const outcomes = await Promise.all(
      devices.map((d) =>
        sender
          .send({ endpoint: d.endpoint, p256dh: d.p256dh, auth: d.auth }, payload)
          .catch(() => ({ ok: false as const })),
      ),
    );
    if (outcomes.some((o) => o.ok)) sent++;
  }
  return { sent, reminders: due.length };
}
