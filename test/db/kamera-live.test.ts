/**
 * Livebilden (20270123000000_kamera_live.sql, src/server/kamera) mot testdatabasen med en
 * låtsaskamera: inloggning med bildkod och kod, uppgifterna i Vault, vem som får titta, och
 * strömmen (nyckelbild först, byte före tidsgränsen, kameran släpps när tittaren stänger).
 */

import { readFileSync } from "node:fs";

import { sql } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import * as s from "@/db/schema";
import { AuthorizationError, listOrganizationsFor } from "@/server/access";
import type { Viewer } from "@/server/data/core/loaders";
import { answerCameraFor, connectCameraFor, type ConnectEvent } from "@/server/kamera/connect";
import type { AudioFrame, CameraClient, LoginStep, VideoFrame } from "@/server/kamera/eufy";
import { openLiveFor, type LiveDeps } from "@/server/kamera/live";
import { createPartReader } from "@/server/kamera/protocol";
import {
  cameraStateFor,
  disconnectCameraFor,
  listCamerasFor,
  readLogin,
} from "@/server/kamera/store";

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

const KEY = new Uint8Array(readFileSync("test/fixtures/kamera.h264"));
const DELTA = Uint8Array.from([0, 0, 1, 0x41, 1, 2]);
const ACCOUNT = { email: "kamera@example.com", password: "hemligt-test", country: "SE" };
const frame = (keyframe: boolean): VideoFrame => ({
  keyframe,
  codec: "h264",
  data: keyframe ? KEY : DELTA,
});

let owner: Viewer;
let reader: Viewer;
let refiller: Viewer;
let stranger: Viewer;
let machineId: string;

/** En låtsaskamera. `steps` är svaren på inloggningen, ett per försök. */
function fake(options: {
  steps?: LoginStep[];
  cameras?: { serial: string; name: string }[];
  play?: (emit: (f: VideoFrame) => void, end: () => void) => void;
  audio?: AudioFrame[];
}) {
  const log = {
    answers: [] as string[],
    stopped: 0,
    closed: 0,
    listening: 0,
    sessions: [] as unknown[],
  };
  const steps = [...(options.steps ?? [{ status: "ok" } as const])];
  const client: CameraClient = {
    login: async () => steps.shift()!,
    answer: async (_kind, text) => {
      log.answers.push(text);
      return steps.shift()!;
    },
    cameras: async () => options.cameras ?? [{ serial: "T8W11TEST1", name: "Kungälv" }],
    live: async () => {
      let onFrame: (f: VideoFrame) => void = () => undefined;
      let onEnd = () => {};
      setTimeout(
        () =>
          options.play?.(
            (f) => onFrame(f),
            () => onEnd(),
          ),
        5,
      );
      return {
        onFrame: (l) => void (onFrame = l),
        onAudio: (l) => {
          log.listening++;
          options.audio?.forEach(l);
        },
        onEnd: (l) => void (onEnd = l),
        stop: () => void log.stopped++,
      };
    },
    events: async () => ({ events: [], receiver: {}, registered: true }),
    session: () => ({ authToken: "ny-session" }),
    close: async () => void log.closed++,
  };
  return {
    log,
    open: async (_login: unknown, session: unknown) => {
      log.sessions.push(session);
      return client;
    },
  };
}

async function connect(
  viewer: Viewer,
  input: object,
  deps: ReturnType<typeof fake>,
  answer?: string,
) {
  const events: ConnectEvent[] = [];
  await connectCameraFor(
    viewer,
    machineId,
    input as never,
    (e) => {
      events.push(e);
      if (e.t === "fraga" && answer)
        void answerCameraFor(viewer, machineId, { id: e.id, text: answer });
    },
    new AbortController().signal,
    { open: deps.open, pollMs: 10, answerTimeoutMs: 3_000 },
  );
  return events;
}

async function watch(
  deps: LiveDeps,
  until: (parts: { kind: number; text: string }[]) => boolean = () => false,
) {
  const stream = await openLiveFor(owner, machineId, new AbortController().signal, deps);
  const parts: { kind: number; text: string }[] = [];
  const read = createPartReader((kind, body) =>
    parts.push({ kind, text: kind === 0 ? Buffer.from(body).toString() : `${body.length}` }),
  );
  const r = stream!.getReader();
  for (;;) {
    const { done, value } = await r.read();
    if (done) break;
    read(value);
    if (until(parts)) {
      await r.cancel();
      break;
    }
  }
  return parts;
}

beforeAll(async () => {
  const user = await createUser(`kameralive-${uniqueSuffix()}@test.binderlab.se`);
  const orgId = await createOrg(user, `Kameralive ${uniqueSuffix()}`);
  const viewerFor = async (u: TestUser, id = orgId): Promise<Viewer> => {
    const who = { userId: u.id, email: u.email };
    return { user: who, organization: (await listOrganizationsFor(who)).find((o) => o.id === id)! };
  };
  owner = await viewerFor(user);
  reader = await viewerFor(await createMember(orgId, "viewer"));
  refiller = await viewerFor(await createMember(orgId, "refiller"));
  const other = await createUser(`kameralive2-${uniqueSuffix()}@test.binderlab.se`);
  stranger = await viewerFor(other, await createOrg(other, `Annan ${uniqueSuffix()}`));
  machineId = await asUser(user, async (tx) => {
    const [m] = await tx
      .insert(s.machines)
      .values({ organizationId: orgId, code: "BL-005", name: "K", activeFrom: "2025-01-01" })
      .returning();
    return m!.id;
  });
});

beforeEach(async () => {
  await disconnectCameraFor(owner, machineId);
});

describe("koppla kameran", () => {
  it("en kamera i kontot väljs direkt, och uppgifterna ligger bara i Vault", async () => {
    const f = fake({});
    expect(await connect(owner, ACCOUNT, f)).toEqual([{ t: "klar" }]);
    expect(await cameraStateFor(owner, machineId)).toEqual({
      connected: true,
      serial: "T8W11TEST1",
    });
    expect(await readLogin(owner.organization.id)).toMatchObject(ACCOUNT);
    expect(f.log.closed).toBe(1);
    const [m] = await rows<{ v: string }>(
      db(),
      sql`select to_jsonb(m)::text as v from public.machines m where id = ${machineId}::uuid`,
    );
    expect(m!.v).not.toContain(ACCOUNT.password);
  });

  it("bildkod, fel tecken och kod via mejl", async () => {
    const f = fake({
      steps: [
        { status: "captcha", image: "data:image/png;base64,AA", retry: false },
        { status: "captcha", image: "data:image/png;base64,BB", retry: true },
        { status: "2fa" },
        { status: "ok" },
      ],
    });
    const events = await connect(owner, ACCOUNT, f, "1234");
    expect(events.map((e) => (e.t === "fraga" ? `${e.kind}${e.retry ? "!" : ""}` : e.t))).toEqual([
      "captcha",
      "captcha!",
      "2fa",
      "klar",
    ]);
    expect(f.log.answers).toEqual(["1234", "1234", "1234"]);
  });

  it("fel lösenord sparas inte", async () => {
    const f = fake({});
    const open = async () => ({
      ...(await f.open(null, null)),
      login: async () => Promise.reject(new Error("fel lösenord")),
    });
    const events = await connect(owner, ACCOUNT, { ...f, open });
    expect(events).toMatchObject([{ t: "fel" }]);
    expect(JSON.stringify(events)).not.toContain(ACCOUNT.password);
    expect(await readLogin(owner.organization.id)).toBeNull();
  });

  it("flera kameror: välj, sedan sparas valet med samma konto", async () => {
    const cameras = [
      { serial: "T8W11AAAA1", name: "A" },
      { serial: "T8W11BBBB2", name: "B" },
    ];
    expect(await connect(owner, ACCOUNT, fake({ cameras }))).toEqual([{ t: "valj", cameras }]);
    const second = fake({ cameras });
    expect(await connect(owner, { serial: "T8W11BBBB2" }, second)).toEqual([{ t: "klar" }]);
    expect(second.log.sessions).toEqual([{ authToken: "ny-session" }]);
    expect((await cameraStateFor(owner, machineId)).serial).toBe("T8W11BBBB2");
    // En kamera som inte finns i kontot går inte att välja.
    expect(await connect(owner, { serial: "T8W11FEL99" }, fake({ cameras }))).toMatchObject([
      { t: "valj" },
    ]);
  });

  it("ingen kamera i kontot säger vad som saknas", async () => {
    expect(await connect(owner, ACCOUNT, fake({ cameras: [] }))).toMatchObject([
      { t: "fel", error: expect.stringContaining("Dela kameran") },
    ]);
  });
});

describe("behörighet", () => {
  it("bara ägare och admin i samma organisation", async () => {
    await connect(owner, ACCOUNT, fake({}));
    for (const v of [reader, refiller, stranger]) {
      const signal = new AbortController().signal;
      await expect(openLiveFor(v, machineId, signal, fake({}))).rejects.toThrow(AuthorizationError);
      await expect(connect(v, ACCOUNT, fake({}))).rejects.toThrow(AuthorizationError);
      await expect(disconnectCameraFor(v, machineId)).rejects.toThrow(AuthorizationError);
      await expect(
        answerCameraFor(v, machineId, { id: crypto.randomUUID(), text: "1" }),
      ).rejects.toThrow(AuthorizationError);
    }
  });

  it("ingen inloggad når hemligheterna i databasen", async () => {
    const org = owner.organization.id;
    for (const call of [
      sql`select private.kamera_secret_read(${org}::uuid, 'login')`,
      sql`select private.kamera_secret_save(${org}::uuid, 'login', '{}'::jsonb)`,
    ]) {
      const user = { id: owner.user.userId, email: owner.user.email } as TestUser;
      expect(await settle(asUser(user, (tx) => tx.execute(call)))).toMatchObject({
        ok: false,
        code: "42501",
      });
    }
  });
});

describe("livebilden", () => {
  beforeEach(async () => {
    await connect(owner, ACCOUNT, fake({}));
  });

  it("börjar på en nyckelbild, säger formatet först och släpper kameran när tittaren stänger", async () => {
    const f = fake({
      play: (emit) => {
        emit(frame(false));
        emit(frame(true));
        emit(frame(false));
      },
    });
    const parts = await watch(f, (p) => p.length >= 3);
    expect(parts.map((p) => p.kind)).toEqual([0, 1, 2]);
    expect(JSON.parse(parts[0]!.text)).toMatchObject({
      t: "video",
      codec: expect.stringMatching(/^avc1\./),
    });
    await expect.poll(() => [f.log.stopped, f.log.closed]).toEqual([1, 1]);
    // Den sparade inloggningen återanvänds i stället för att logga in på nytt.
    expect(f.log.sessions).toEqual([{ authToken: "ny-session" }]);
  });

  it("ber om ett byte före tidsgränsen och slutar själv", async () => {
    const f = fake({ play: (emit) => emit(frame(true)) });
    const parts = await watch({ open: f.open, switchAfterMs: 60, stopAfterMs: 150 });
    expect(parts.map((p) => p.kind)).toEqual([0, 1, 0]);
    expect(parts[2]!.text).toBe('{"t":"byt"}');
    expect(f.log).toMatchObject({ stopped: 1, closed: 1 });
  });

  it("ljudet följer bara med när tittaren har bett om det", async () => {
    const make = () =>
      fake({
        play: (emit) => emit(frame(true)),
        audio: [{ codec: "g711a", data: new Uint8Array(160).fill(0xaa) }],
      });
    const quiet = make();
    expect((await watch(quiet, (p) => p.length >= 2)).map((p) => p.kind)).toEqual([0, 1]);
    expect(quiet.log.listening).toBe(0);
    const loud = make();
    const parts = await watch({ open: loud.open, sound: true }, (p) => p.length >= 4);
    expect(JSON.parse(parts[0]!.text)).toEqual({ t: "ljud", rate: 8000 });
    // 160 prov à två byte.
    expect(parts[1]).toEqual({ kind: 3, text: "320" });
    expect(parts.slice(2).map((p) => p.kind)).toEqual([0, 1]);
  });

  it("säger varför när kameran är tyst, slutar eller kräver ny inloggning", async () => {
    const quiet = await watch({ open: fake({}).open, startTimeoutMs: 40 });
    expect(JSON.parse(quiet[0]!.text)).toMatchObject({ t: "slut", retry: true });
    const ended = await watch(fake({ play: (_emit, end) => end() }));
    expect(JSON.parse(ended[0]!.text)).toMatchObject({ t: "slut", retry: true });
    const login = await watch(fake({ steps: [{ status: "2fa" }] }));
    expect(JSON.parse(login[0]!.text)).toMatchObject({ t: "slut", retry: false });
  });

  it("kräver Eufy en kod försöker vi inte igen förrän ägaren har loggat in på nytt", async () => {
    await watch(fake({ steps: [{ status: "2fa" }] }));
    const next = fake({ play: (emit) => emit(frame(true)) });
    const parts = await watch(next);
    expect(JSON.parse(parts[0]!.text)).toMatchObject({ t: "slut", retry: false });
    expect(next.log.sessions).toEqual([]);
    const again = fake({});
    expect(await connect(owner, {}, again)).toEqual([{ t: "klar" }]);
    expect(again.log.sessions).toEqual([null]);
    expect((await watch(next, (p) => p.length >= 2)).map((p) => p.kind)).toEqual([0, 1]);
  });

  it("Hem listar kamerorna bara för ägare och admin", async () => {
    expect(await listCamerasFor(owner)).toEqual([{ machineId, code: "BL-005", name: "K" }]);
    for (const v of [reader, refiller, stranger]) expect(await listCamerasFor(v)).toEqual([]);
  });

  it("borttagen kamera ger ingen ström och glömmer kontot", async () => {
    await disconnectCameraFor(owner, machineId);
    const signal = new AbortController().signal;
    expect(await openLiveFor(owner, machineId, signal, fake({}))).toBeNull();
    expect(await readLogin(owner.organization.id)).toBeNull();
  });
});
