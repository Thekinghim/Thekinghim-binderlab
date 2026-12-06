/**
 * Larm som når ägaren (batch 4) mot testdatabasen. Inga anrop till Awish eller Nayax:
 * Nayax är en låtsasklient med en låtsasklocka.
 *
 * - Nayax: en stoppad inloggning ger ett kritiskt larm och en avisering direkt; en lyckad
 *   hämtning stänger det med "Köpen hämtas från Nayax igen".
 * - Systemlarm: en varning som blir kritisk aviseras igen; ett kritiskt larm som står öppet
 *   påminns efter sex timmar, men inte under de tysta timmarna.
 * - Schemat: tre anrop till Awish-synken som inte fick svar i tid larmar.
 * - Påfyllningar: äldre än ett dygn byter till "Binderlab har slutat försöka" (utan ett falskt
 *   "Alla påfyllningar har nått Awish"); påfyllningar som aldrig skickas larmar ägaren.
 * - Nayax Lynx: med 3 s per automat och tio automater hämtas alla inom tre körningar, och
 *   täckningen gäller per automat. En avbruten körning sparar inget fel.
 * - Vakten (/api/cron/vakt) körs utan pg_cron.
 */

import { sql } from "drizzle-orm";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { AWISH_PUSH_AUTO_RETRY_HOURS } from "../../src/analytics/watch";
import * as s from "../../src/db/schema";
import { listOrganizationsFor } from "../../src/server/access";
import { AUTO_RETRY_MAX_AGE_MS } from "../../src/server/awish/web-service";
import type { Viewer } from "../../src/server/data/core/loaders";
import { raiseAndNotify } from "../../src/server/monitoring/failures";
import { syncWatchAlerts, watchFor } from "../../src/server/monitoring/watch";
import type { LynxApi } from "../../src/server/nayax/lynx";
import { pollNayaxSource, writeNayaxState } from "../../src/server/nayax/lynx-sync";
import { saveNayaxTokenFor } from "../../src/server/nayax/manage";
import { nayaxCoversMachine } from "../../src/server/nayax/reconcile";

import { asPostgres, asUser, createOrg, createUser, db, one, rows, type TestUser } from "./helpers";

vi.mock("server-only", () => ({}));

const ENV = { MAIL_PROVIDER: "outbox" } as const;
const MIN = 60_000;

class Rollback extends Error {}

async function inRollback(
  fn: (tx: Parameters<Parameters<typeof asPostgres>[0]>[0]) => Promise<void>,
) {
  await asPostgres(async (tx) => {
    await fn(tx);
    throw new Rollback();
  }).catch((error: unknown) => {
    if (!(error instanceof Rollback)) throw error;
  });
}

async function viewerFor(u: TestUser, org: string): Promise<Viewer> {
  const user = { userId: u.id, email: u.email };
  const organization = (await listOrganizationsFor(user)).find((o) => o.id === org);
  if (!organization) throw new Error("Saknar medlemskap");
  return { user, organization };
}

/** En organisation där ägaren får alla larm med e-post, utan tysta timmar. */
async function orgWithOwner(): Promise<{ owner: TestUser; orgId: string }> {
  const owner = await createUser();
  const orgId = await createOrg(owner);
  await asUser(owner, (tx) =>
    tx
      .update(s.alertSubscriptions)
      .set({ channels: ["email"], quietStart: null, quietEnd: null })
      .where(sql`organization_id = ${orgId}::uuid and user_id = ${owner.id}::uuid`),
  );
  return { owner, orgId };
}

async function alertsFor(orgId: string, key: string) {
  return rows<{ status: string; severity: string; title: string; notify_count: number }>(
    db(),
    sql`select status, severity::text, title, notify_count from public.alerts
        where organization_id = ${orgId}::uuid and incident_key = ${key}
        order by triggered_at`,
  );
}

async function subjects(orgId: string): Promise<string[]> {
  return (
    await rows<{ subject: string }>(
      db(),
      sql`select subject from public.alert_deliveries
          where organization_id = ${orgId}::uuid order by created_at, id`,
    )
  ).map((r) => r.subject);
}

async function nayaxSource(orgId: string, config: Record<string, unknown>): Promise<string> {
  const row = await one<{ id: string }>(
    db(),
    sql`insert into public.data_sources (organization_id, provider, name, source_timezone, config)
        values (${orgId}::uuid, 'nayax', 'Nayax', 'Europe/Stockholm',
                ${JSON.stringify({ nayax: config })}::jsonb)
        returning id::text as id`,
  );
  return row.id;
}

describe("Nayax: stoppad inloggning", () => {
  it("kritiskt larm och avisering direkt; en lyckad hämtning stänger det med ett besked", async () => {
    const { orgId } = await orgWithOwner();
    const now = new Date();
    const sourceId = await nayaxSource(orgId, {
      login: {
        username: "agaren",
        savedAt: new Date(now.getTime() - 3 * 60 * MIN).toISOString(),
        method: "lynx-login",
        lastSignInOk: true,
        lastOkAt: new Date(now.getTime() - 2 * MIN).toISOString(),
      },
    });
    // login-sync.ts halt(): hämtningen stoppas tills ägaren testar inloggningen.
    await writeNayaxState(db(), sourceId, "login", {
      halted: true,
      haltedAt: now.toISOString(),
      haltedReason:
        "Nayax godtog inte den nya inloggningen (401). Hämtningen är stoppad tills du testar inloggningen igen.",
      lastErrorAt: now.toISOString(),
      lastError: "Nayax godtog inte den nya inloggningen (401).",
      lastErrorKind: "halted",
    });
    await syncWatchAlerts(db(), orgId, now, ENV);
    const open = await alertsFor(orgId, `watch:nayax:${sourceId}`);
    expect(open).toMatchObject([
      { status: "open", severity: "critical", title: "Hämtningen från Nayax är stoppad" },
    ]);
    expect(await subjects(orgId)).toEqual(["Hämtningen från Nayax är stoppad"]);
    // Samma läge i nästa körning: ingen ny avisering.
    await syncWatchAlerts(db(), orgId, new Date(now.getTime() + 5 * MIN), ENV);
    expect(await subjects(orgId)).toHaveLength(1);

    // Ägaren testar inloggningen, och nästa hämtning går igenom.
    const later = new Date(now.getTime() + 10 * MIN);
    await writeNayaxState(db(), sourceId, "login", {
      halted: false,
      haltedAt: null,
      haltedReason: null,
      lastSignInOk: true,
      lastOkAt: later.toISOString(),
      lastError: null,
      lastErrorKind: null,
    });
    await syncWatchAlerts(db(), orgId, later, ENV);
    expect((await alertsFor(orgId, `watch:nayax:${sourceId}`)).map((a) => a.status)).toEqual([
      "closed",
    ]);
    expect(await subjects(orgId)).toEqual([
      "Hämtningen från Nayax är stoppad",
      "Köpen hämtas från Nayax igen",
    ]);
  });

  it("en arkiverad källa med ett öppet larm stängs också", async () => {
    const { orgId } = await orgWithOwner();
    const now = new Date();
    const sourceId = await nayaxSource(orgId, {
      login: { username: "agaren", halted: true, haltedReason: "Stoppad." },
    });
    await syncWatchAlerts(db(), orgId, now, ENV);
    expect(await alertsFor(orgId, `watch:nayax:${sourceId}`)).toHaveLength(1);
    await db().execute(
      sql`update public.data_sources set archived_at = now() where id = ${sourceId}::uuid`,
    );
    await syncWatchAlerts(db(), orgId, new Date(now.getTime() + 5 * MIN), ENV);
    expect((await alertsFor(orgId, `watch:nayax:${sourceId}`)).map((a) => a.status)).toEqual([
      "closed",
    ]);
    // Arkiverad är inte detsamma som att köpen hämtas igen: inget sådant besked.
    expect(await subjects(orgId)).toEqual(["Hämtningen från Nayax är stoppad"]);
  });

  it("inloggningen borttagen (inget sparat sätt kvar): stängs utan besked", async () => {
    const { orgId } = await orgWithOwner();
    const now = new Date();
    const sourceId = await nayaxSource(orgId, {
      login: { username: "agaren", halted: true, haltedReason: "Stoppad." },
    });
    await syncWatchAlerts(db(), orgId, now, ENV);
    await db().execute(
      sql`update public.data_sources set config = '{"nayax": {}}'::jsonb
          where id = ${sourceId}::uuid`,
    );
    await syncWatchAlerts(db(), orgId, new Date(now.getTime() + 5 * MIN), ENV);
    expect((await alertsFor(orgId, `watch:nayax:${sourceId}`)).map((a) => a.status)).toEqual([
      "closed",
    ]);
    expect(await subjects(orgId)).toEqual(["Hämtningen från Nayax är stoppad"]);
  });
});

describe("systemlarm som blir allvarligare eller står öppna", () => {
  const input = (orgId: string, severity: "warning" | "critical", now: Date) => ({
    organizationId: orgId,
    kind: "job_failed" as const,
    key: "watch:test-eskalering",
    severity,
    title: severity === "critical" ? "Det står still" : "Det går långsamt",
    detail: "Test.",
    rule: "Test.",
    link: "/drift",
    now,
  });

  it("en varning som blir kritisk aviseras en andra gång", async () => {
    const { orgId } = await orgWithOwner();
    const t0 = new Date();
    await raiseAndNotify(db(), input(orgId, "warning", t0));
    await raiseAndNotify(db(), input(orgId, "warning", new Date(t0.getTime() + 5 * MIN)));
    expect(await subjects(orgId)).toEqual(["Det går långsamt"]);
    await raiseAndNotify(db(), input(orgId, "critical", new Date(t0.getTime() + 10 * MIN)));
    expect(await subjects(orgId)).toEqual(["Det går långsamt", "Det står still"]);
    // Kritiskt igen strax efter: ingen ny.
    await raiseAndNotify(db(), input(orgId, "critical", new Date(t0.getTime() + 15 * MIN)));
    expect(await subjects(orgId)).toHaveLength(2);
    expect(await alertsFor(orgId, "watch:test-eskalering")).toMatchObject([
      { status: "open", severity: "critical", notify_count: 2 },
    ]);
  });

  it("två körningar samtidigt (Awish-cronen och vakten): en avisering, inte två", async () => {
    const { orgId } = await orgWithOwner();
    const t0 = new Date();
    await Promise.all([
      raiseAndNotify(db(), input(orgId, "warning", t0)),
      raiseAndNotify(db(), input(orgId, "warning", t0)),
    ]);
    expect(await subjects(orgId)).toEqual(["Det går långsamt"]);
    const t1 = new Date(t0.getTime() + 10 * MIN);
    await Promise.all([
      raiseAndNotify(db(), input(orgId, "critical", t1)),
      raiseAndNotify(db(), input(orgId, "critical", t1)),
      raiseAndNotify(db(), input(orgId, "critical", t1)),
    ]);
    expect(await subjects(orgId)).toEqual(["Det går långsamt", "Det står still"]);
    const t2 = new Date(t1.getTime() + 6 * 60 * MIN);
    await Promise.all([
      raiseAndNotify(db(), input(orgId, "critical", t2)),
      raiseAndNotify(db(), input(orgId, "critical", t2)),
    ]);
    expect(await subjects(orgId)).toHaveLength(3);
  });

  it("också för den som bara vill ha kritiska larm (varningen nådde ingen)", async () => {
    const { owner, orgId } = await orgWithOwner();
    await asUser(owner, (tx) =>
      tx
        .update(s.alertSubscriptions)
        .set({ minSeverity: "critical" })
        .where(sql`organization_id = ${orgId}::uuid and user_id = ${owner.id}::uuid`),
    );
    const t0 = new Date();
    await raiseAndNotify(db(), input(orgId, "warning", t0));
    expect(await subjects(orgId)).toEqual([]);
    await raiseAndNotify(db(), input(orgId, "critical", new Date(t0.getTime() + 10 * MIN)));
    expect(await subjects(orgId)).toEqual(["Det står still"]);
  });

  it("kritiskt och öppet: påminnelse efter sex timmar, inte under de tysta timmarna", async () => {
    const { owner, orgId } = await orgWithOwner();
    // Kl. 12 lokal tid (Europe/Stockholm, vintertid UTC+1).
    const noon = new Date("2026-12-07T11:00:00Z");
    await raiseAndNotify(db(), input(orgId, "critical", noon));
    await raiseAndNotify(db(), input(orgId, "critical", new Date(noon.getTime() + 5 * 60 * MIN)));
    expect(await subjects(orgId)).toHaveLength(1);
    await raiseAndNotify(db(), input(orgId, "critical", new Date(noon.getTime() + 6 * 60 * MIN)));
    expect(await subjects(orgId)).toEqual(["Det står still", "Det står still"]);
    // Tysta timmar 22–07: klockan 00:30 lokal tid kommer ingen påminnelse …
    await asUser(owner, (tx) =>
      tx
        .update(s.alertSubscriptions)
        .set({ quietStart: "22:00", quietEnd: "07:00" })
        .where(sql`organization_id = ${orgId}::uuid and user_id = ${owner.id}::uuid`),
    );
    const night = new Date("2026-12-07T23:30:00Z");
    await raiseAndNotify(db(), input(orgId, "critical", night));
    expect(await subjects(orgId)).toHaveLength(2);
    // … men nästa körning efter natten tar den.
    await raiseAndNotify(db(), input(orgId, "critical", new Date("2026-12-08T06:05:00Z")));
    expect(await subjects(orgId)).toHaveLength(3);
    // Kvitterat: inga fler påminnelser.
    await db().execute(
      sql`update public.alerts set acknowledged_at = now()
          where organization_id = ${orgId}::uuid and incident_key = 'watch:test-eskalering'`,
    );
    await raiseAndNotify(db(), input(orgId, "critical", new Date("2026-12-08T13:00:00Z")));
    expect(await subjects(orgId)).toHaveLength(3);
  });
});

describe("schemat och Awish-synken", () => {
  it("tre anrop som inte fick svar i tid larmar; ett lyckat tar bort raden", async () => {
    const { orgId } = await orgWithOwner();
    await db().execute(
      sql`insert into public.data_sources
            (organization_id, provider, name, source_timezone, status, secret_ref)
          values (${orgId}::uuid, 'awish_grpc', 'Awish', 'Asia/Shanghai', 'active', ${`${orgId}/awish:test`})`,
    );
    await inRollback(async (tx) => {
      await tx.execute(sql`delete from private.cron_calls where job = 'awish'`);
      await tx.execute(
        sql`insert into private.cron_calls (job, request_id, called_at, answered_at, timed_out, error)
            select 'awish', g, now() - make_interval(mins => 10 + 5 * g),
                   now() - make_interval(mins => 5 + 5 * g), true, 'Timeout was reached'
            from generate_series(1, 3) g`,
      );
      const lines = await watchFor(tx as never, orgId, new Date(), ENV);
      const line = lines.find((l) => l.key === "schema:awish");
      expect(line).toMatchObject({
        level: "critical",
        title: "Den schemalagda hämtningen från Awish går inte igenom",
      });
      expect(line!.detail).toContain("men fick inget svar i tid.");
      await syncWatchAlerts(tx as never, orgId, new Date(), ENV);
      const [alert] = await rows<{ severity: string }>(
        tx,
        sql`select severity::text from public.alerts
            where organization_id = ${orgId}::uuid and incident_key = 'watch:schema:awish'
              and status = 'open'`,
      );
      expect(alert?.severity).toBe("critical");

      // Det senaste anropet gick igenom: ingen rad.
      await tx.execute(
        sql`insert into private.cron_calls (job, request_id, called_at, answered_at, status_code, timed_out)
            values ('awish', 99, now() - interval '13 minutes', now() - interval '12 minutes', 200, false)`,
      );
      const after = await watchFor(tx as never, orgId, new Date(), ENV);
      expect(after.map((l) => l.key)).not.toContain("schema:awish");
    });
  });
});

describe("påfyllningar som inte når Awish", () => {
  it("samma gräns som de automatiska försöken (web-service.ts)", () => {
    expect(AWISH_PUSH_AUTO_RETRY_HOURS * 3_600_000).toBe(AUTO_RETRY_MAX_AGE_MS);
  });

  it("äldre än ett dygn: ny rad och nytt larm, utan ett falskt 'har nått Awish'", async () => {
    const { owner, orgId } = await orgWithOwner();
    const [m] = await asUser(owner, (tx) =>
      tx
        .insert(s.machines)
        .values([{ organizationId: orgId, code: "BL-901", name: "Test", activeFrom: "2026-10-01" }])
        .returning(),
    );
    const failedAt = new Date(Date.now() - 2 * 60 * MIN);
    await db().execute(sql`
      insert into public.automation_log (organization_id, kind, machine_id, units, occurred_at)
      values (${orgId}::uuid, 'awish_push_failed', ${m!.id}::uuid, 0, ${failedAt.toISOString()}::timestamptz)`);
    const t1 = new Date();
    await syncWatchAlerts(db(), orgId, t1, ENV);
    expect((await alertsFor(orgId, "watch:awish:push")).map((a) => a.status)).toEqual(["open"]);
    // Ett dygn senare (samma väntande sändning): Binderlab försöker inte längre själv.
    const t2 = new Date(failedAt.getTime() + 25 * 60 * MIN);
    const lines = await watchFor(db(), orgId, t2, ENV);
    const stopped = lines.find((l) => l.key === "awish:push-stopped");
    expect(stopped?.detail).toContain("Binderlab har slutat försöka själv");
    expect(lines.map((l) => l.key)).not.toContain("awish:push");
    await syncWatchAlerts(db(), orgId, t2, ENV);
    expect((await alertsFor(orgId, "watch:awish:push")).map((a) => a.status)).toEqual(["closed"]);
    expect((await alertsFor(orgId, "watch:awish:push-stopped")).map((a) => a.status)).toEqual([
      "open",
    ]);
    const sent = await subjects(orgId);
    expect(sent).not.toContain("Alla påfyllningar har nått Awish");
    expect(sent.at(-1)).toBe("Påfyllningen i en automat har inte nått Awish på över ett dygn");
  });

  it("påfyllningar som aldrig skickas till Awish (inte kopplad): en varning till ägaren", async () => {
    const { owner, orgId } = await orgWithOwner();
    const [m] = await asUser(owner, (tx) =>
      tx
        .insert(s.machines)
        .values([{ organizationId: orgId, code: "BL-902", name: "Test", activeFrom: "2026-10-01" }])
        .returning(),
    );
    await inRollback(async (tx) => {
      // 'awish_push_manual' loggas av batch 1 (påfyllningen sparad, inget skickar den);
      // kontrollen i den här databasen kan sakna sorten.
      await tx.execute(
        sql`alter table public.automation_log drop constraint if exists automation_log_kind_check`,
      );
      await tx.execute(sql`
        insert into public.automation_log (organization_id, kind, machine_id, units, occurred_at)
        values (${orgId}::uuid, 'awish_push_manual', ${m!.id}::uuid, 0, now() - interval '10 minutes')`);
      const line = (await watchFor(tx as never, orgId, new Date(), ENV)).find(
        (l) => l.key === "awish:manual",
      );
      expect(line).toMatchObject({
        level: "warning",
        title: "Påfyllningen i en automat nådde inte Awish",
      });
      // En lyckad sändning efteråt (automaten kopplades): ingen rad.
      await tx.execute(sql`
        insert into public.automation_log (organization_id, kind, machine_id, units, occurred_at)
        values (${orgId}::uuid, 'awish_push', ${m!.id}::uuid, 1, now() - interval '1 minute')`);
      const after = await watchFor(tx as never, orgId, new Date(), ENV);
      expect(after.map((l) => l.key)).not.toContain("awish:manual");
      // Ett nytt försök som gick fram ('awish_push_cleared') räknas också som en lyckad
      // sändning.
      await tx.execute(sql`
        insert into public.automation_log (organization_id, kind, machine_id, units, occurred_at)
        values (${orgId}::uuid, 'awish_push_manual', ${m!.id}::uuid, 0, now() - interval '30 seconds'),
               (${orgId}::uuid, 'awish_push_cleared', ${m!.id}::uuid, 1, now() - interval '10 seconds')`);
      const cleared = await watchFor(tx as never, orgId, new Date(), ENV);
      expect(cleared.map((l) => l.key)).not.toContain("awish:manual");
    });
  });
});

describe("Nayax Lynx: turordning och täckning per automat", () => {
  const TOKEN = "lynx-test-token-turordning-0123456789";
  const IDS = Array.from({ length: 10 }, (_, i) => String(9_400_001 + i));
  let owner: TestUser;
  let orgId: string;
  let sourceId: string;
  let machineIds: string[];
  let clock: number;
  const fetchedLog: string[] = [];

  /** 3 s per automat, på låtsasklockan. */
  const slowApi = (): LynxApi => ({
    machines: async () =>
      IDS.map((id) => ({
        machineId: id,
        name: `Automat ${id}`,
        number: null,
        serial: null,
        deviceSerial: null,
      })),
    lastSales: async (id: string) => {
      clock += 3_000;
      fetchedLog.push(id);
      return [];
    },
  });

  beforeAll(async () => {
    owner = await createUser();
    orgId = await createOrg(owner);
    ({ dataSourceId: sourceId } = await saveNayaxTokenFor(
      await viewerFor(owner, orgId),
      { token: TOKEN },
      { serviceDb: db() },
    ));
    const created = await asUser(owner, (tx) =>
      tx
        .insert(s.machines)
        .values(
          IDS.map((id, i) => ({
            organizationId: orgId,
            code: `BL-${700 + i}`,
            name: `Automat ${id}`,
            activeFrom: "2026-10-01",
          })),
        )
        .returning(),
    );
    machineIds = created.map((m) => m.id);
    clock = Date.parse("2026-12-06T10:00:00Z");
  });

  afterEach(() => {
    fetchedLog.length = 0;
  });

  async function run() {
    const startedAt = clock;
    return pollNayaxSource(
      {
        db: db(),
        connect: () => slowApi(),
        now: () => new Date(clock),
        deadlineAt: startedAt + 10_000,
      },
      sourceId,
    );
  }

  it("tio automater à 3 s: alla hämtas inom tre körningar, och täckningen gäller per automat", async () => {
    const first = await run();
    expect(first).toMatchObject({ ok: true, machines: 10 });
    // Koppla Nayax-automaterna till våra (samma ordning).
    for (const [i, id] of IDS.entries()) {
      await db().execute(
        sql`update public.source_machines set machine_id = ${machineIds[i]!}::uuid
            where organization_id = ${orgId}::uuid and data_source_id = ${sourceId}::uuid
              and external_id = ${id}`,
      );
    }
    const inFirst = [...fetchedLog];
    expect(inFirst.length).toBeGreaterThan(0);
    expect(inFirst.length).toBeLessThan(10);
    const at = new Date(clock);
    const covered = await db().transaction(async (tx) =>
      Promise.all(machineIds.map((m) => nayaxCoversMachine(tx, orgId, m, at))),
    );
    // Täckningen per automat: de som hämtades, inte de andra.
    expect(covered).toEqual(IDS.map((id) => inFirst.includes(id)));

    const all = new Set(inFirst);
    for (let i = 0; i < 2; i++) {
      clock += 5 * MIN;
      fetchedLog.length = 0;
      await run();
      for (const id of fetchedLog) all.add(id);
    }
    expect([...all].sort()).toEqual([...IDS].sort());
    // En körning som tidsgränsen kortade är ett svar från Nayax: inget larm.
    const lines = await watchFor(db(), orgId, new Date(clock), ENV);
    expect(lines.map((l) => l.key)).not.toContain(`nayax:${sourceId}`);
  });

  it("cronens tid tar slut mitt i ett anrop: inget fel sparas, och nästa körning fortsätter", async () => {
    const before = await one<{ lynx: Record<string, unknown> }>(
      db(),
      sql`select config #> '{nayax,lynx}' as lynx from public.data_sources where id = ${sourceId}::uuid`,
    );
    const controller = new AbortController();
    clock += 5 * MIN;
    const r = await pollNayaxSource(
      {
        db: db(),
        connect: () => ({
          machines: slowApi().machines,
          lastSales: async () => {
            controller.abort();
            throw new Error("aborted");
          },
        }),
        now: () => new Date(clock),
        deadlineAt: clock + 10_000,
        signal: controller.signal,
      },
      sourceId,
    );
    expect(r.ok).toBe(true);
    const after = await one<{ lynx: Record<string, unknown> }>(
      db(),
      sql`select config #> '{nayax,lynx}' as lynx from public.data_sources where id = ${sourceId}::uuid`,
    );
    expect(after.lynx.lastErrorAt ?? null).toBe(before.lynx.lastErrorAt ?? null);
    expect(after.lynx.nextIndex).toBe(before.lynx.nextIndex);
  });
});

describe("/api/cron/vakt utan pg_cron", () => {
  it("larmar och svarar 200 i en databas utan pg_cron", { timeout: 180_000 }, async () => {
    const { orgId } = await orgWithOwner();
    const sourceId = await nayaxSource(orgId, {
      login: { username: "agaren", halted: true, haltedReason: "Stoppad i test." },
    });
    const cron = await one<{ ok: boolean }>(
      db(),
      sql`select to_regnamespace('cron') is null as ok`,
    );
    expect(cron.ok).toBe(true);
    const saved = process.env.CRON_SECRET;
    process.env.CRON_SECRET = "vakt-test-hemlighet-0123456789";
    try {
      const { GET } = await import("../../src/app/api/cron/vakt/route");
      const res = await GET(
        new Request("http://localhost/api/cron/vakt", {
          headers: { authorization: "Bearer vakt-test-hemlighet-0123456789" },
        }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { watch: { raised: number } };
      expect(body.watch.raised).toBeGreaterThan(0);
    } finally {
      if (saved === undefined) delete process.env.CRON_SECRET;
      else process.env.CRON_SECRET = saved;
    }
    expect(await alertsFor(orgId, `watch:nayax:${sourceId}`)).toMatchObject([
      { status: "open", severity: "critical" },
    ]);
  });
});
