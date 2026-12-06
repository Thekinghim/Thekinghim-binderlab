/**
 * Aviseringar för systemlarm: när ett systemlarm (misslyckat jobb, rapportutskick,
 * månadsutkast) skapas läggs utskick i kön (alert_deliveries) till dem som prenumererar,
 * med samma regler som larmjobbets egna larm (routeNotifications: typ, lägsta allvar,
 * tysta timmar). Larmjobbet skickar kön var 10:e minut (deliverDue), även när
 * utvärderingen för organisationen misslyckas.
 *
 * Påfyllaren får aldrig systemlarm (allowedSubscriptions släpper bara automat och lager).
 * Samma öppna incident som ses igen aviseras bara när den blir allvarligare ('escalated')
 * eller som påminnelse ('reminder'), se raiseAndNotify. En påminnelse skickas bara till den
 * som kan få den nu: under de tysta timmarna hoppas den över (nästa körning efter natten
 * tar den), så att inga påminnelser samlas till morgonen.
 */

import "server-only";

import { and, eq, sql } from "drizzle-orm";

import { routeNotifications, type AlertNotification } from "@/analytics/alerts";
import type { Db } from "@/db/client";
import * as s from "@/db/schema";

import { ALERT_KINDS } from "@/server/alerts/subscriptions";

import type { SystemAlertInput } from "./system-alerts";

/**
 * Lägger utskicken för ett nytt systemlarm i kön. Ger antalet utskick. `roles` begränsar
 * mottagarna till medlemmar med de rollerna (Daglig kontroll: bara ägare och admin).
 */
export async function notifySystemAlert(
  db: Db,
  alertId: string,
  input: SystemAlertInput,
  options: {
    readonly roles?: readonly string[];
    /**
     * "resolved": beskedet att det fungerar igen (vakten för Awish). Går till dem som fick
     * larmet, också utan "Meddela när det är löst" (en push, inte fler).
     */
    readonly reason?: "new" | "resolved" | "escalated" | "reminder";
    /**
     * Senaste aviseringen som anroparen såg (raiseSystemAlert). Har den ändrats när raden är
     * låst har en annan körning (Awish-cronen och vakten samtidigt) redan aviserat: inget
     * skickas. Utelämnat = ingen kontroll.
     */
    readonly expectLastNotifiedAt?: string | null;
  } = {},
): Promise<number> {
  // Dynamisk import: larmjobbet (evaluate) importerar själv felövervakningen.
  const { allowedSubscriptions, loadSubscriptions } = await import("@/server/alerts/evaluate");
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    if (options.expectLastNotifiedAt !== undefined) {
      // Låser incidenten: en samtidig körning väntar här och ser sedan den nya aviseringen.
      const [locked] = Array.from(
        await tx.execute<{ last_notified_at: unknown }>(
          sql`select last_notified_at from public.alerts
              where organization_id = ${input.organizationId}::uuid and id = ${alertId}::uuid
              for update`,
        ),
      );
      if (!locked) return 0;
      const seen =
        locked.last_notified_at === null || locked.last_notified_at === undefined
          ? null
          : new Date(locked.last_notified_at as string | Date).getTime();
      const expected =
        options.expectLastNotifiedAt === null ? null : Date.parse(options.expectLastNotifiedAt);
      if (seen !== expected) return 0;
    }
    const [org] = await tx
      .select({ timezone: s.organizations.timezone })
      .from(s.organizations)
      .where(eq(s.organizations.id, input.organizationId));
    if (!org) return 0;
    const rows = (await loadSubscriptions(tx, input.organizationId)).filter(
      (r) => !options.roles || (r.role !== undefined && options.roles.includes(r.role)),
    );
    // Systemlarm som inte går att välja under Notiser (misslyckat jobb, misslyckad rapport)
    // går till ägare och admin även när de har valt enskilda typer: valet kan aldrig ha
    // varit ett nej till dem, och det är larmen om att appen själv har slutat fungera.
    const selectable = ALERT_KINDS.includes(input.kind);
    const operators = new Set(
      rows.filter((r) => r.role === "owner" || r.role === "admin").map((r) => r.userId),
    );
    const resolved = options.reason === "resolved";
    const subs = allowedSubscriptions(rows).map((sub) => ({
      ...sub,
      ...(resolved ? { notifyResolved: true } : {}),
      kinds:
        !selectable && sub.kinds !== "all" && operators.has(sub.userId)
          ? [...sub.kinds, input.kind]
          : sub.kinds,
      timeZone: org.timezone,
    }));
    const notification: AlertNotification = {
      incidentId: alertId,
      key: input.key,
      kind: input.kind,
      severity: input.severity,
      reason: options.reason ?? "new",
      machineId: null,
      titleId: null,
      title: input.title,
      detail: input.detail,
      at: now.toISOString(),
      evidence: {
        rule: input.rule,
        period: null,
        orderIds: [],
        dates: [],
        titleIds: [],
        machineIds: [],
        storeIds: [],
        recipientIds: [],
        figures: (input.figures ?? []).map((f) => ({ ...f, unit: "count" as const })),
      },
      link: input.link,
    };
    const routed = routeNotifications([notification], subs, now);
    // En påminnelse som skulle vänta ut de tysta timmarna skickas inte alls.
    const deliveries = options.reason === "reminder" ? routed.filter((d) => !d.deferred) : routed;
    for (const d of deliveries) {
      await tx.insert(s.alertDeliveries).values({
        organizationId: input.organizationId,
        userId: d.userId,
        sendAt: new Date(d.sendAt),
        deferred: d.deferred,
        status: "pending",
        subject: d.subject.slice(0, 300) || "Larm",
        items: d.items as unknown[],
        alertIds: [alertId],
        results: [],
      });
    }
    if (deliveries.length > 0) {
      await tx
        .update(s.alerts)
        .set({
          lastNotifiedAt: now,
          notifiedSeverity: input.severity,
          notifyCount: sql`${s.alerts.notifyCount} + 1`,
        })
        .where(and(eq(s.alerts.organizationId, input.organizationId), eq(s.alerts.id, alertId)));
    }
    return deliveries.length;
  });
}
