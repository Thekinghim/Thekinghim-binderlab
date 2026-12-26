/**
 * Kameratjänsten bakom ett litet gränssnitt, så att resten av koden (och testerna) inte känner
 * till paketet. Paketet är inofficiellt: allt som kan ändras hos tillverkaren stannar här.
 *
 * Loggar aldrig: paketets fel kan innehålla kontots uppgifter.
 */

import "server-only";

import type { CameraLogin } from "./store";

export type LoginStep =
  | { readonly status: "ok" }
  | { readonly status: "captcha"; readonly image: string; readonly retry: boolean }
  | { readonly status: "2fa" };

/** Google känner inte igen mottagaren av händelser: den behöver skapas på nytt. */
export class ReceiverRejected extends Error {}

export interface VideoFrame {
  readonly keyframe: boolean;
  readonly codec: string;
  readonly data: Uint8Array;
}

export interface AudioFrame {
  readonly codec: "aac-lc" | "aac-eld" | "g711a";
  readonly data: Uint8Array;
  /** Uppgifterna som AAC-ELD behöver. */
  readonly config?: Uint8Array;
}

export interface LiveVideo {
  onFrame(listener: (frame: VideoFrame) => void): void;
  /** Bara när någon har bett om ljud. */
  onAudio(listener: (frame: AudioFrame) => void): void;
  onEnd(listener: () => void): void;
  stop(): void;
}

export interface CameraEvent {
  readonly serial: string;
  readonly kind: "person" | "motion";
  readonly at: Date;
}

export interface CameraClient {
  login(): Promise<LoginStep>;
  answer(kind: "captcha" | "2fa", text: string): Promise<LoginStep>;
  cameras(): Promise<{ serial: string; name: string }[]>;
  live(serial: string, signal: AbortSignal): Promise<LiveVideo>;
  /**
   * Händelserna (rörelse, person) sedan sist. `saved` är mottagaren från förra gången; den nya
   * ska sparas. Lyssnar i `ms` och kopplar sedan ner.
   */
  events(
    saved: object | null,
    ms: number,
  ): Promise<{
    events: CameraEvent[];
    receiver: object;
    /** Sant när Eufy säkert vet att händelserna ska till mottagaren. */
    registered: boolean;
  }>;
  /** Inloggningen att spara till nästa gång. null = ingen. */
  session(): object | null;
  close(): Promise<void>;
}

export type OpenCameraClient = (
  login: CameraLogin,
  session: object | null,
) => Promise<CameraClient>;

/** Kamerans händelsekoder (paketets push-events): bara rörelse och person, inga ansikten. */
const EVENT_KINDS: Readonly<Record<number, CameraEvent["kind"]>> = {
  3101: "motion",
  3102: "person",
  3111: "person",
  3112: "person",
};

export const eventKind = (code: unknown): CameraEvent["kind"] | undefined =>
  EVENT_KINDS[Number(code)];

/** Tiden i händelsen: sekunder eller millisekunder, annars när den skickades. */
export function eventTime(...values: unknown[]): Date | null {
  for (const v of values) {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 1e9) continue;
    return new Date(n < 1e11 ? n * 1000 : n);
  }
  return null;
}

export const openEufyClient: OpenCameraClient = async (login, saved) => {
  // Läses först när någon tittar: paketet är stort och behövs inte på någon annan sida.
  const { EufyMega } = await import("@mega-yfue/eufy-sdk");
  type Session = Parameters<
    NonNullable<ConstructorParameters<typeof EufyMega>[0]["store"]>["save"]
  >[0];
  let session = (saved as Session | null) ?? null;
  type PushStore = NonNullable<ConstructorParameters<typeof EufyMega>[0]["pushStore"]>;
  type Receiver = NonNullable<ReturnType<PushStore["load"]>>;
  let receiver: Receiver | null = null;
  const client = new EufyMega({
    email: login.email,
    password: login.password,
    countryCode: login.country,
    openudid: login.deviceId,
    store: {
      load: () => session,
      save: (s) => {
        session = s;
      },
      clear: () => {
        session = null;
      },
    },
    pushStore: {
      load: () => receiver,
      save: (r) => {
        receiver = r;
      },
      clear: () => {
        receiver = null;
      },
    },
    // Bara videon: inga larm, ingen bevakning och ingen sökning på det lokala nätet.
    autoRealtime: false,
    pollMs: 0,
    storedSnapshotCache: false,
    noBroadcast: true,
  });
  let errors = 0;
  client.on("error", () => {
    errors++;
  });
  // Paketet sväljer en utgången inloggning när det lyssnar på händelser: fånga den här.
  let expired: Error | null = null;
  client.on("sessionExpired", (error: Error) => {
    expired = error;
  });

  const step = (r: Awaited<ReturnType<typeof client.login>>): LoginStep =>
    r.status === "ok"
      ? { status: "ok" }
      : r.status === "captcha"
        ? { status: "captcha", image: r.image, retry: r.retry }
        : { status: "2fa" };

  const listCameras = async () => {
    const found: { serial: string; name: string }[] = [];
    for (const d of await client.getDevices()) {
      if (!d.p2pDid && !d.stationSn) continue;
      const device = await client.getDevice(d.sn);
      if (device.has("camera")) found.push({ serial: d.sn, name: d.name ?? d.model });
    }
    return found;
  };

  return {
    login: async () => step(await client.login()),
    answer: async (kind, text) =>
      step(await (kind === "captcha" ? client.solveCaptcha(text) : client.submitVerifyCode(text))),
    cameras: async () => {
      const found = await listCameras();
      if (found.length > 0) return found;
      // Ett nytt extrakonto: tacka ja till delningen åt ägaren, så att det blir ett steg mindre.
      type Invite = Parameters<typeof client.api.confirmShareInvites>[0][number];
      const invites = await client.api.getShareInvites<Invite>(false);
      if (invites.length === 0) return [];
      await client.api.confirmShareInvites(invites);
      return listCameras();
    },
    live: async (serial, signal) => {
      const device = await client.getDevice(serial);
      const stream = await device.camera?.()?.live?.({ powered: "wired", signal });
      if (!stream) throw new Error("Kameran har ingen livebild.");
      return {
        onFrame: (listener) => void stream.on("video", listener),
        onAudio: (listener) => void stream.on("audio", listener),
        onEnd: (listener) => {
          stream.on("error", () => listener());
          stream.on("stop", () => listener());
        },
        stop: () => stream.stop(),
      };
    },
    events: async (savedReceiver, ms) => {
      receiver = savedReceiver as Receiver | null;
      const events: CameraEvent[] = [];
      const before = errors;
      client.on("push", (e) => {
        const kind = eventKind(e.eventType);
        const serial = e.deviceSn ?? e.stationSn;
        const at = eventTime(
          e.payload.trigger_time,
          e.payload.event_time,
          e.payload.create_time,
          e.raw.sent,
        );
        if (kind && serial && at) events.push({ serial, kind, at });
      });
      // Bara händelserna, inte paketets övriga bevakning: metoden är inte öppen i typerna, men
      // versionen är låst (package.json).
      const push = await (
        client as unknown as {
          startPush(signal: AbortSignal): Promise<{ getPersistentIds(): string[]; close(): void }>;
        }
      )
        .startPush(AbortSignal.timeout(30_000))
        .catch((error: unknown) => {
          throw error instanceof Error && error.message.startsWith("MCS login error")
            ? new ReceiverRejected()
            : error;
        });
      await new Promise((resolve) => setTimeout(resolve, ms));
      const ids = push.getPersistentIds();
      push.close();
      if (expired) throw expired as Error;
      return {
        events,
        receiver: { ...receiver!, persistentIds: ids },
        registered: errors === before,
      };
    },
    session: () => session,
    close: () => client.disconnect(),
  };
};
