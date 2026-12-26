/**
 * Kamerans smarta funktioner (20270124000000_kamera_smart.sql, src/server/kamera/smart.ts) mot
 * testdatabasen med en låtsaskamera som skickar riktig H.264/H.265: inställningen, larmen efter
 * flera kontroller i rad, hyllorna, rörelsenotisen och vem som får läsa och ändra.
 */

import { VideoEncoder, VideoFrame as Frame } from "@napi-rs/webcodecs";
import { sql } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { AuthorizationError, listOrganizationsFor } from "@/server/access";
import type { Viewer } from "@/server/data/core/loaders";
import { ReceiverRejected } from "@/server/kamera/eufy";
import type {
  AudioFrame,
  CameraClient,
  CameraEvent,
  LoginStep,
  VideoFrame,
} from "@/server/kamera/eufy";
import { decodePicture } from "@/server/kamera/picture";
import type { ShelfReader } from "@/server/kamera/shelf";
import { changeSmartFor, loadSmartFor, runCameraJobs, type SmartDeps } from "@/server/kamera/smart";
import { START_AREAS } from "@/server/kamera/smart-model";
import {
  disconnectCameraFor,
  resumeSmart,
  saveCameraSerialFor,
  saveSecret,
} from "@/server/kamera/store";
import type { PushPayload, PushSender } from "@/server/notify/push";

import * as s from "@/db/schema";

import {
  asUser,
  createMember,
  createOrg,
  createUser,
  db,
  rows,
  settle,
  uniqueSuffix,
  type TestUser,
} from "./helpers";

const W = 640;
const H = 360;

/** Ett rum med automaten; skärmen kan vara svart. */
function scene(screenOn: boolean): Uint8Array {
  const data = new Uint8Array((W * H * 3) / 2).fill(128);
  const inside = (a: { x: number; y: number; w: number; h: number }, x: number, y: number) =>
    x >= a.x * W && x < (a.x + a.w) * W && y >= a.y * H && y < (a.y + a.h) * H;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let v = 60 + 90 * Math.abs(Math.sin(x / 53)) * Math.abs(Math.cos(y / 71));
      if (inside(START_AREAS.glass, x, y)) v = y % 60 < 20 ? 80 : 200;
      if (inside(START_AREAS.screen, x, y)) v = screenOn ? 190 : 18;
      data[y * W + x] = v;
    }
  }
  return data;
}

async function encode(codec: string, screenOn: boolean): Promise<VideoFrame> {
  const parts: Uint8Array[] = [];
  const encoder = new VideoEncoder({
    output: (chunk) => {
      const b = new Uint8Array(chunk.byteLength);
      chunk.copyTo(b);
      parts.push(b);
    },
    error: (e) => {
      throw e;
    },
  });
  const hevc = codec.startsWith("hev");
  encoder.configure({
    codec,
    width: W,
    height: H,
    bitrate: 2_000_000,
    framerate: 15,
    ...(hevc ? { hevc: { format: "annexb" } } : { avc: { format: "annexb" } }),
  } as Parameters<typeof encoder.configure>[0]);
  const f = new Frame(scene(screenOn), {
    format: "I420",
    codedWidth: W,
    codedHeight: H,
    timestamp: 0,
  });
  encoder.encode(f, { keyFrame: true });
  await encoder.flush();
  f.close();
  encoder.close();
  return { keyframe: true, codec: hevc ? "h265" : "h264", data: parts[0]! };
}

let good: VideoFrame;
let black: VideoFrame;
let owner: Viewer;
let admin: Viewer;
let reader: Viewer;
let stranger: Viewer;
let orgId: string;
let machineId: string;
let count = 0;
/** Testets klocka: varje kontroll är en kvart efter den förra. */
let clock = new Date();
const SERIAL = "T8W11TEST1";
const CREDS = { androidId: "123", securityToken: "456" };

function fake(
  o: {
    frame?: VideoFrame | null;
    audio?: AudioFrame[];
    events?: CameraEvent[];
    step?: LoginStep;
    fail?: Error;
    /** Den snabba läsningen misslyckas. */
    inbox?: Error;
    registered?: boolean;
    /** Händer medan mottagaren anmäls. */
    registering?: () => Promise<unknown>;
    during?: () => Promise<unknown>;
  } = {},
) {
  const log = { opened: 0, receivers: [] as unknown[], quick: [] as unknown[] };
  const client: CameraClient = {
    login: async () => o.step ?? { status: "ok" },
    answer: async () => ({ status: "ok" }),
    cameras: async () => [],
    live: async () => {
      if (o.fail) throw o.fail;
      await o.during?.();
      return {
        onFrame: (l) => {
          if (o.frame) setTimeout(() => l(o.frame!), 1);
        },
        onAudio: (l) => o.audio?.forEach(l),
        onEnd: () => undefined,
        stop: () => undefined,
      };
    },
    events: async (saved) => {
      if (o.fail) throw o.fail;
      log.receivers.push(saved);
      await o.registering?.();
      return {
        events: o.events ?? [],
        receiver: { creds: CREDS, persistentIds: ["1"] },
        registered: o.registered ?? true,
      };
    },
    session: () => ({ authToken: "t2" }),
    close: async () => undefined,
  };
  const deps: SmartDeps = {
    open: async () => {
      log.opened++;
      return client;
    },
    frameTimeoutMs: 300,
    listenMs: 0,
    retryMs: 0,
    // Den snabba läsningen: samma händelser, och en egen räkning.
    inbox: async (receiver) => {
      if (o.inbox) throw o.inbox;
      log.quick.push(receiver.persistentIds);
      return { events: o.events ?? [], receiver: { ...receiver, persistentIds: ["2"] } };
    },
    reader: null,
    sender: null,
    now: clock,
  };
  return { deps, log };
}

const smart = async () =>
  (
    await rows(
      db(),
      sql`select *, check_at::text as c, motion_at::text as p from public.camera_smart
        where machine_id = ${machineId}::uuid`,
    )
  )[0] as Record<string, unknown> & { state: Record<string, unknown> };
const alerts = () =>
  rows(
    db(),
    sql`select title, message as detail, status, incident_key as key from public.alerts
      where organization_id = ${orgId}::uuid and kind = 'camera_watch'
        and incident_key like ${`%:${machineId}`} order by triggered_at, id`,
  );
const due = async () => {
  clock = new Date(clock.getTime() + 15 * 60_000);
  await db()
    .execute(sql`update public.camera_smart set check_at = ${clock.toISOString()}::timestamptz
    where machine_id = ${machineId}::uuid`);
};
const expired = () => Object.assign(new Error("utgången"), { name: "SessionExpiredError" });
const session = async () =>
  (
    await rows<{ v: unknown }>(
      db(),
      sql`select private.kamera_secret_read(${orgId}::uuid, 'session') as v`,
    )
  )[0]!.v;
async function setUp() {
  expect(
    await changeSmartFor(owner, machineId, { do: "bild" }, fake({ frame: good }).deps),
  ).toMatchObject({
    ok: true,
    image: expect.stringMatching(/^data:image\/jpeg;base64,/),
  });
  expect(
    await changeSmartFor(
      owner,
      machineId,
      { do: "rutor", areas: START_AREAS, on: "vakt" },
      fake().deps,
    ),
  ).toMatchObject({ ok: true, view: { watch: true, ready: true } });
}

beforeAll(async () => {
  good = await encode("avc1.42c01e", true);
  black = await encode("avc1.42c01e", false);
  const user = await createUser(`kamerasmart-${uniqueSuffix()}@test.binderlab.se`);
  orgId = await createOrg(user, `Kamerasmart ${uniqueSuffix()}`);
  const viewerFor = async (u: TestUser, id = orgId): Promise<Viewer> => {
    const who = { userId: u.id, email: u.email };
    return { user: who, organization: (await listOrganizationsFor(who)).find((x) => x.id === id)! };
  };
  owner = await viewerFor(user);
  admin = await viewerFor(await createMember(orgId, "admin"));
  reader = await viewerFor(await createMember(orgId, "viewer"));
  const other = await createUser(`kamerasmart2-${uniqueSuffix()}@test.binderlab.se`);
  stranger = await viewerFor(other, await createOrg(other, `Annan ${uniqueSuffix()}`));
  for (const v of [owner, admin]) {
    await db().execute(sql`insert into public.push_subscriptions
      (organization_id, user_id, endpoint, p256dh, auth_secret)
      values (${orgId}::uuid, ${v.user.userId}::uuid,
        ${`https://fcm.googleapis.com/fcm/send/${uniqueSuffix()}`}, ${"p".repeat(87)}, ${"a".repeat(22)})`);
  }
});

beforeEach(async () => {
  clock = new Date();
  const [m] = await db()
    .insert(s.machines)
    .values({
      organizationId: orgId,
      code: `BL-${String(++count).padStart(3, "0")}`,
      name: "Kungälv",
    })
    .returning();
  machineId = m!.id;
  await db().execute(sql`delete from public.camera_events where organization_id = ${orgId}::uuid`);
  await db().execute(sql`delete from public.camera_smart where organization_id = ${orgId}::uuid`);
  await db().execute(
    sql`update public.machines set camera_serial = ${SERIAL} where id = ${machineId}::uuid`,
  );
  await saveSecret(orgId, "login", {
    email: "k@example.com",
    password: "x",
    country: "SE",
    deviceId: "d",
  });
  await saveSecret(orgId, "session", { authToken: "t" });
  await saveSecret(orgId, "push", {});
});

describe("kameravakten", () => {
  it("läser både H.264 och H.265", async () => {
    for (const codec of ["avc1.42c01e", "hev1.1.6.L93.B0"]) {
      const p = await decodePicture(await encode(codec, true));
      expect([p.width, p.height]).toEqual([W, H]);
      expect(p.y[Math.floor(0.3 * H) * W + Math.floor(0.69 * W)]).toBeGreaterThan(0);
    }
  });

  it("larmar om en svart skärm först när den syns två gånger, och stänger larmet sedan", async () => {
    await setUp();
    await due();
    expect(await runCameraJobs(fake({ frame: black }).deps)).toMatchObject({
      checked: 1,
      failed: 0,
    });
    expect((await smart()).state).toMatchObject({ problem: "skarm", streak: 1 });
    expect(await alerts()).toEqual([]);
    // Nästa försök kommer om tio minuter, inte vid nästa ordinarie kontroll.
    expect(Date.parse(String((await smart()).c)) - clock.getTime()).toBeLessThan(11 * 60_000);
    await due();
    await runCameraJobs(fake({ frame: black }).deps);
    expect(await alerts()).toMatchObject([
      { title: "Kungälv: Skärmen ser svart ut", status: "open", key: `camera_watch:${machineId}` },
    ]);
    await due();
    await runCameraJobs(fake({ frame: good }).deps);
    expect(await alerts()).toMatchObject([{ status: "closed" }]);
    expect((await smart()).state).toMatchObject({ problem: null, streak: 0 });
  });

  it("kameran som inte svarar larmas efter tre försök, och inget på tur ger inget anrop", async () => {
    await setUp();
    const quiet = fake({ frame: null });
    expect(await runCameraJobs(quiet.deps)).toEqual({ checked: 0, polled: 0, failed: 0 });
    expect(quiet.log.opened).toBe(0);
    for (const open of [0, 0, 1]) {
      await due();
      await runCameraJobs(fake({ frame: null }).deps);
      expect((await alerts()).length).toBe(open);
    }
  });

  it("vill Eufy ha en ny inloggning säger vi till direkt och försöker inte igen själva", async () => {
    await setUp();
    await due();
    await runCameraJobs(fake({ step: { status: "2fa" } }).deps);
    expect(await alerts()).toMatchObject([{ title: "Kungälv: Kameran behöver loggas in igen" }]);
    await due();
    const again = fake({ frame: good });
    await runCameraJobs(again.deps);
    expect(again.log.opened).toBe(0);
  });

  it("en utgången inloggning mitt i en körning stoppar också de automatiska försöken", async () => {
    await setUp();
    await due();
    await runCameraJobs(fake({ fail: expired() }).deps);
    expect(await session()).toEqual({ stopp: true });
    expect((await smart()).state).toMatchObject({ problem: "logga-in" });
    // Ny inloggning: larmet stängs och automaten kollas direkt.
    await saveSecret(orgId, "session", { authToken: "ny" });
    await resumeSmart(orgId);
    expect(await alerts()).toMatchObject([{ status: "closed" }]);
    expect((await smart()).state).toMatchObject({ problem: null, streak: 0 });
  });

  it("olika problem, en omstart eller två tryck i rad räknas inte som flera kontroller", async () => {
    await setUp();
    await due();
    await runCameraJobs(fake({ frame: null }).deps);
    await due();
    await runCameraJobs(fake({ frame: black }).deps);
    expect((await smart()).state).toMatchObject({ problem: "skarm", streak: 1 });
    await changeSmartFor(owner, machineId, { do: "kolla" }, fake({ frame: black }).deps);
    expect((await smart()).state).toMatchObject({ streak: 1 });
    await changeSmartFor(owner, machineId, { do: "vakt", on: false }, fake().deps);
    await changeSmartFor(owner, machineId, { do: "vakt", on: true }, fake().deps);
    expect((await smart()).state).toMatchObject({ problem: null, streak: 0 });
    await due();
    await runCameraJobs(fake({ frame: black }).deps);
    expect(await alerts()).toEqual([]);
  });

  it("ändras något under en pågående kontroll kastas den, och inget larm blir kvar", async () => {
    await setUp();
    await due();
    await runCameraJobs(fake({ frame: black }).deps);
    await due();
    const during = () => changeSmartFor(owner, machineId, { do: "vakt", on: false }, fake().deps);
    await runCameraJobs(fake({ frame: black, during }).deps);
    expect(await smart()).toMatchObject({ watch_on: false, state: { problem: null } });
    expect(await alerts()).toEqual([]);
  });

  it("ett nytt konto under en körning skrivs inte över", async () => {
    await setUp();
    await due();
    const during = async () => {
      await saveSecret(orgId, "login", {
        email: "n@example.com",
        password: "y",
        country: "SE",
        deviceId: "e",
      });
      await saveSecret(orgId, "session", { authToken: "nya kontot" });
    };
    await runCameraJobs(fake({ frame: good, during }).deps);
    expect(await session()).toEqual({ authToken: "nya kontot" });
  });

  it("en annan kamera nollställer rutorna", async () => {
    await setUp();
    await saveCameraSerialFor(owner, machineId, "T8W11ANNAN");
    expect(await smart()).toMatchObject({ watch_on: false, areas: null, reference: null });
  });

  it("jobbet som inte hinner lägger tillbaka kontrollen i kön", async () => {
    await setUp();
    await due();
    await runCameraJobs({ ...fake({ frame: good }).deps, runMs: -1 });
    expect(Date.parse(String((await smart()).c))).toBe(clock.getTime());
  });

  it("sparar bara 64 x 36 gråvärden, aldrig bilden", async () => {
    await setUp();
    const row = await smart();
    expect(Buffer.from(String(row.reference), "base64").length).toBe(64 * 36);
    expect(JSON.stringify(row)).not.toContain("data:image");
  });
});

describe("hyllorna", () => {
  const reading = (empty: number[]): ShelfReader => ({
    model: "claude-opus-5-5",
    read: async (jpeg, lanes) => {
      expect(jpeg.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
      expect(lanes.map((l) => l.slotNo)).toEqual([17, 18, 19, 20, 21]);
      return {
        answer: { lasbar: true, fack: empty.map((nummer) => ({ nummer, sakerhet: "hog" })) },
        usage: { inputTokens: 1500, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    },
  });

  it("ett fack som ser tomt ut två gånger i rad larmas; andra nummer räknas inte", async () => {
    const [source] = await rows<{ id: string }>(
      db(),
      sql`insert into public.data_sources (organization_id, name, provider)
          values (${orgId}::uuid, ${`V ${uniqueSuffix()}`}, 'vndy') returning id`,
    );
    const [sm] = await rows<{ id: string }>(
      db(),
      sql`insert into public.source_machines (organization_id, data_source_id, external_id, machine_id)
          values (${orgId}::uuid, ${source!.id}::uuid, ${uniqueSuffix()}, ${machineId}::uuid) returning id`,
    );
    await db().execute(sql`insert into public.vndy_lanes
      (organization_id, data_source_id, source_machine_id, slot_no, name, quantity, read_at)
      select ${orgId}::uuid, ${source!.id}::uuid, ${sm!.id}::uuid, n, 'Vara ' || n,
        case when n = 22 then 0 else 5 end, now() from generate_series(17, 22) n`);
    await setUp();
    const deps = (empty: number[]) => {
      clock = new Date(clock.getTime() + 15 * 60_000);
      return { ...fake({ frame: good }).deps, reader: reading(empty) };
    };
    await changeSmartFor(owner, machineId, { do: "hyllor", on: true }, deps([]));
    await changeSmartFor(owner, machineId, { do: "kolla" }, deps([17, 22, 99]));
    expect((await smart()).state).toMatchObject({ maybe: [17], empty: [], shelfOk: true });
    expect(await alerts()).toEqual([]);
    await changeSmartFor(owner, machineId, { do: "kolla" }, deps([17]));
    expect(await alerts()).toMatchObject([
      { title: "Kungälv: Fack 17 ser tomt ut", detail: expect.stringContaining("Vara 17, 5 st") },
    ]);
    // Ett tryck till direkt läser inte om (och kostar inget).
    await changeSmartFor(
      owner,
      machineId,
      { do: "kolla" },
      { ...deps([]), now: new Date(clock.getTime() - 10 * 60_000) },
    );
    expect((await smart()).state).toMatchObject({ maybe: [17] });
    // Ägare och admin ser larmet, läsaren inte.
    const seen = (v: Viewer) =>
      asUser(
        { id: v.user.userId, email: v.user.email } as TestUser,
        async (tx) =>
          Array.from(
            await tx.execute(
              sql`select 1 from public.alerts where kind = 'camera_watch' and incident_key = ${`camera_shelf:${machineId}`}`,
            ),
          ).length,
      );
    expect([await seen(owner), await seen(admin), await seen(reader)]).toEqual([1, 1, 0]);
    // Nästan allt tomt är en dålig bild, inte en tom automat.
    await changeSmartFor(owner, machineId, { do: "kolla" }, deps([17, 18, 19, 20, 21]));
    expect((await smart()).state).toMatchObject({ shelfOk: false, shelfNote: "otydlig" });
    await changeSmartFor(owner, machineId, { do: "kolla" }, deps([]));
    expect(await alerts()).toMatchObject([{ status: "closed" }]);
    expect(
      await rows(
        db(),
        sql`select status, cost_ore > 0 as paid from public.ai_runs
          where organization_id = ${orgId}::uuid and purpose = 'camera_shelf'`,
      ),
    ).toEqual(Array(4).fill({ status: "ok", paid: true }));
  });
});

describe("rörelsenotisen", () => {
  const NOW = new Date("2026-12-26T01:10:00Z"); // 02:10 i Sverige
  const event = (minutesAgo: number, kind: "person" | "motion" = "person", serial = SERIAL) => ({
    serial,
    kind,
    at: new Date(NOW.getTime() - minutesAgo * 60_000),
  });
  function outbox() {
    const sent: PushPayload[] = [];
    const sender: PushSender = {
      kind: "outbox",
      send: async (_t, p) => {
        sent.push(p);
        return { ok: true, detail: "" };
      },
    };
    return { sent, sender };
  }
  const poll = async (events: CameraEvent[], sender: PushSender, now = NOW) => {
    await db()
      .execute(sql`update public.camera_smart set motion_at = ${now.toISOString()}::timestamptz
      where machine_id = ${machineId}::uuid`);
    const f = fake({ events });
    await runCameraJobs({ ...f.deps, sender, now });
    return f.log;
  };
  const on = { do: "rorelse", on: true, from: "22:00", to: "07:00" } as const;

  it("den som står kvar på natten ger en notis till den som slog på den, med tiden men utan bild", async () => {
    expect(await changeSmartFor(owner, machineId, on, { ...fake().deps, now: NOW })).toMatchObject({
      ok: true,
      view: { motion: { on: true, from: "22:00", to: "07:00" }, watch: false },
    });
    const box = outbox();
    const log = await poll(
      [event(3), event(3, "person", "T8W11ANNAN"), event(60 * 6), event(50)],
      box.sender,
    );
    // Mottagaren från förra gången används igen.
    expect(log).toMatchObject({ opened: 0, quick: [["1"]] });
    // En enda händelse: någon gick förbi.
    expect(box.sent).toEqual([]);
    // En minut senare står personen kvar, också när det kommer i nästa hämtning.
    await poll([event(2)], box.sender);
    expect(box.sent).toMatchObject([
      { title: "Någon står vid automaten", body: "Kungälv kl. 02:07. Tryck för att titta live." },
    ]);
    // Kl. 20:10 ligger utanför tiderna, och den andra kameran är inte min.
    const view = await loadSmartFor(owner, machineId, { reader: null });
    expect(view.events.map((e) => e.at)).toEqual([
      event(2).at.toISOString(),
      event(3).at.toISOString(),
      event(50).at.toISOString(),
    ]);
    // Samma händelse igen, och en ny inom en kvart: ingen ny notis.
    await poll([event(3), event(1)], box.sender);
    expect(box.sent).toHaveLength(1);
    const later = new Date(NOW.getTime() + 20 * 60_000);
    const at = new Date(later.getTime() - 60_000);
    // Annan rörelse än en person syns i listan men ger ingen notis.
    await poll([{ ...event(0, "motion"), at }], box.sender, later);
    expect(box.sent).toHaveLength(1);
    expect((await loadSmartFor(owner, machineId, { reader: null })).events[0]).toMatchObject({
      kind: "motion",
    });
    await poll([{ ...event(0), at }], box.sender, later);
    expect(box.sent).toHaveLength(1);
    const stay = { ...event(0), at: new Date(at.getTime() + 30_000) };
    await poll([stay], box.sender, later);
    expect(box.sent).toHaveLength(2);
  });

  it("händelserna hämtas varje minut utan inloggning, och mottagaren anmäls på nytt ibland", async () => {
    const receiver = async () =>
      (
        await rows<{ v: Record<string, unknown> }>(
          db(),
          sql`select private.kamera_secret_read(${orgId}::uuid, 'push') as v`,
        )
      )[0]!.v;
    const run = async (o: Parameters<typeof fake>[0], minutes: number) => {
      const now = new Date(NOW.getTime() + minutes * 60_000);
      await db()
        .execute(sql`update public.camera_smart set motion_at = ${now.toISOString()}::timestamptz
        where machine_id = ${machineId}::uuid`);
      const f = fake(o);
      await runCameraJobs({ ...f.deps, now });
      const row = await smart();
      const next = Math.round((new Date(row.p as string).getTime() - now.getTime()) / 1000);
      return { ...f.log, next, failed: row.state.motionFailed };
    };
    const always = { ...on, from: "00:00", to: "00:00" };
    await changeSmartFor(owner, machineId, always, { ...fake().deps, now: NOW });
    expect(await run({}, 1)).toMatchObject({ opened: 0, quick: [["1"]], next: 30, failed: false });
    expect(await run({}, 2)).toMatchObject({ opened: 0, quick: [["2"]] });
    expect(await receiver()).toMatchObject({
      persistentIds: ["2"],
      registeredAt: NOW.toISOString(),
    });
    // Ett nätfel: händelserna ligger kvar, nytt försök nästa minut.
    expect(await run({ inbox: new Error("nät") }, 3)).toMatchObject({ next: 30, failed: true });
    // Google känner inte igen mottagaren: en ny skapas direkt, men aldrig varje minut.
    const nej = { inbox: new ReceiverRejected() };
    expect(await run(nej, 20)).toMatchObject({ opened: 1, receivers: [null], next: 30 });
    expect(await run(nej, 21)).toMatchObject({ opened: 0, next: 600, failed: true });
    expect(await receiver()).toEqual({});
    expect(await run({ fail: new Error("nät") }, 31)).toMatchObject({ next: 600, failed: true });
    // Eufy tog inte emot anmälan: den görs om efter en halvtimme.
    expect(await run({ registered: false }, 41)).toMatchObject({ receivers: [null], next: 30 });
    expect(await run({}, 70)).toMatchObject({ opened: 0 });
    expect(await run({}, 72)).toMatchObject({ opened: 1 });
    const h = 72 + 6 * 60;
    expect(await run({}, h - 1)).toMatchObject({ opened: 0 });
    // Svarar inte Eufy när det är dags läses kön ändå, och anmälan får vänta.
    expect(await run({ fail: new Error("nät") }, h + 1)).toMatchObject({
      opened: 1,
      quick: [["2"]],
      next: 30,
      failed: false,
    });
    expect(await run({}, h + 2)).toMatchObject({ opened: 0 });
    // Likadant när Eufy vill ha en ny inloggning, men då sägs det till.
    expect(await run({ fail: expired() }, h + 40)).toMatchObject({ next: 30, failed: true });
    expect(await alerts()).toMatchObject([{ key: `camera_login:${machineId}`, status: "open" }]);
    expect(await run({}, h + 41)).toMatchObject({ opened: 0, quick: [["2"]], failed: false });
    expect(await alerts()).toMatchObject([{ status: "open" }]);
  });

  it("en mottagare som dött under dagen byts ut, och två samtidiga anmälningar läker", async () => {
    await changeSmartFor(owner, machineId, on, { ...fake().deps, now: NOW });
    const save = (v: object) => saveSecret(orgId, "push", v);
    const read = async () =>
      (
        await rows<{ v: Record<string, unknown> }>(
          db(),
          sql`select private.kamera_secret_read(${orgId}::uuid, 'push') as v`,
        )
      )[0]!.v;
    const go = async (o: Parameters<typeof fake>[0]) => {
      await db()
        .execute(sql`update public.camera_smart set motion_at = ${NOW.toISOString()}::timestamptz
        where machine_id = ${machineId}::uuid`);
      await runCameraJobs({ ...fake(o).deps, now: NOW });
    };
    await save({ creds: CREDS, persistentIds: [] });
    await go({ fail: new ReceiverRejected() });
    expect(await read()).toEqual({});
    // En annan körning sparar sin mottagare medan vår anmäls: den sparade anmäls igen nästa gång.
    const other = { creds: { ...CREDS, androidId: "999" }, persistentIds: [] };
    await go({ registering: () => save({ ...other, registeredAt: NOW.toISOString() }) });
    expect(await read()).toEqual(other);
  });

  it("den som går förbi ger ingen notis om ett äldre besök", async () => {
    await changeSmartFor(owner, machineId, on, { ...fake().deps, now: NOW });
    const box = outbox();
    const after = (m: number) => new Date(NOW.getTime() + m * 60_000);
    await poll([event(2), event(1)], box.sender);
    expect(box.sent).toHaveLength(1);
    // Personen står kvar några minuter till.
    await poll([event(-2), event(-3)], box.sender, after(4));
    // 17 minuter senare går någon förbi.
    await poll([event(-17)], box.sender, after(17));
    expect(box.sent).toHaveLength(1);
    await poll([event(-18)], box.sender, after(18));
    expect(box.sent).toHaveLength(2);
  });

  it("en lång kontroll av automaten fördröjer inte nästa hämtning", async () => {
    await setUp();
    await changeSmartFor(owner, machineId, on, { ...fake().deps, now: NOW });
    await db().execute(sql`update public.camera_smart
      set check_at = ${NOW.toISOString()}::timestamptz, motion_at = ${NOW.toISOString()}::timestamptz
      where machine_id = ${machineId}::uuid`);
    let next = 0;
    const f = fake({
      frame: good,
      during: async () => {
        next = new Date((await smart()).p as string).getTime() - NOW.getTime();
      },
    });
    await runCameraJobs({ ...f.deps, now: NOW });
    expect(next).toBe(30_000);
    expect((await smart()).state).toMatchObject({ problem: null });
  });

  it("provnotisen går bara till den som trycker, och säger till när ingen telefon tar emot", async () => {
    const box = outbox();
    const deps = { ...fake().deps, sender: box.sender };
    expect(await changeSmartFor(owner, machineId, { do: "prov" }, deps)).toMatchObject({
      ok: true,
    });
    expect(box.sent).toMatchObject([{ title: "Provnotis från kameran" }]);
    expect(await changeSmartFor(owner, machineId, { do: "prov" }, fake().deps)).toMatchObject({
      ok: false,
    });
  });

  it("självtestet provar ljud, händelser och notis, och sparar bara antal", async () => {
    await setUp();
    await changeSmartFor(owner, machineId, on, fake().deps);
    await db().execute(sql`update public.camera_smart set state = state || '{"provNu": true}'::jsonb
      where machine_id = ${machineId}::uuid`);
    await due();
    const box = outbox();
    const audio = [{ codec: "g711a" as const, data: new Uint8Array(160) }];
    const f = fake({ frame: good, audio, events: [event(3), event(3, "person", "T8W11ANNAN")] });
    await runCameraJobs({ ...f.deps, sender: box.sender, soundMs: 5 });
    expect((await smart()).state).toMatchObject({
      provNu: false,
      problem: null,
      prov: {
        soundParts: 1,
        soundCodec: "g711a",
        soundSamples: 160,
        events: 2,
        mine: 1,
        persons: 1,
        notice: true,
      },
    });
    expect(box.sent.filter((p) => p.title === "Provnotis från kameran")).toHaveLength(1);
  });

  it("två ägare kan ha den var för sig", async () => {
    await changeSmartFor(owner, machineId, on, fake().deps);
    expect((await loadSmartFor(admin, machineId, { reader: null })).motion.on).toBe(false);
    await changeSmartFor(admin, machineId, on, fake().deps);
    const box = outbox();
    await poll([event(2), event(1)], box.sender);
    expect(box.sent).toHaveLength(2);
    await changeSmartFor(owner, machineId, { ...on, on: false }, fake().deps);
    expect(await smart()).toMatchObject({ motion_on: true, motion_user_ids: [admin.user.userId] });
    await changeSmartFor(admin, machineId, { ...on, on: false }, fake().deps);
    expect(await smart()).toMatchObject({ motion_on: false });
  });

  it("en utgången inloggning larmas, och larmet stängs när notisen slås av", async () => {
    await changeSmartFor(owner, machineId, on, fake().deps);
    await db()
      .execute(sql`update public.camera_smart set motion_at = ${clock.toISOString()}::timestamptz
      where machine_id = ${machineId}::uuid`);
    // Märks när mottagaren anmäls på nytt. Till dess kommer händelserna ändå.
    const now = new Date(clock.getTime() + 7 * 3_600_000);
    await runCameraJobs({ ...fake({ fail: expired() }).deps, now });
    expect((await smart()).state).toMatchObject({ motionFailed: true });
    expect(await alerts()).toMatchObject([{ key: `camera_login:${machineId}`, status: "open" }]);
    await changeSmartFor(owner, machineId, { ...on, on: false }, fake().deps);
    expect(await alerts()).toMatchObject([{ status: "closed" }]);
  });
});

describe("behörighet", () => {
  it("bara ägare och admin ändrar och läser, och ingen skriver förbi servern", async () => {
    await setUp();
    for (const v of [reader, stranger]) {
      await expect(
        changeSmartFor(v, machineId, { do: "vakt", on: false }, fake().deps),
      ).rejects.toThrow(AuthorizationError);
      await expect(loadSmartFor(v, machineId)).rejects.toThrow(AuthorizationError);
    }
    const count = (v: Viewer) =>
      asUser(
        { id: v.user.userId, email: v.user.email } as TestUser,
        async (tx) => Array.from(await tx.execute(sql`select 1 from public.camera_smart`)).length,
      );
    expect(await count(owner)).toBe(1);
    expect(await count(admin)).toBe(1);
    expect(await count(reader)).toBe(0);
    expect(await count(stranger)).toBe(0);
    const forged = await settle(
      asUser({ id: owner.user.userId, email: owner.user.email } as TestUser, (tx) =>
        tx.execute(sql`update public.camera_smart set watch_on = false`),
      ),
    );
    expect(forged.ok).toBe(false);
  });

  it("utan inställda rutor går vakten inte att slå på, och en borttagen kamera stänger allt", async () => {
    expect(await changeSmartFor(owner, machineId, { do: "vakt", on: true }, fake().deps)).toEqual({
      ok: false,
      error: "Ställ in rutorna först.",
    });
    await setUp();
    await disconnectCameraFor(owner, machineId);
    expect(await smart()).toMatchObject({ watch_on: false, motion_on: false, reference: null });
  });
});
