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

export interface VideoFrame {
  readonly keyframe: boolean;
  readonly codec: string;
  readonly data: Uint8Array;
}

export interface LiveVideo {
  onFrame(listener: (frame: VideoFrame) => void): void;
  onEnd(listener: () => void): void;
  stop(): void;
}

export interface CameraClient {
  login(): Promise<LoginStep>;
  answer(kind: "captcha" | "2fa", text: string): Promise<LoginStep>;
  cameras(): Promise<{ serial: string; name: string }[]>;
  live(serial: string, signal: AbortSignal): Promise<LiveVideo>;
  /** Inloggningen att spara till nästa gång. null = ingen. */
  session(): object | null;
  close(): Promise<void>;
}

export type OpenCameraClient = (
  login: CameraLogin,
  session: object | null,
) => Promise<CameraClient>;

export const openEufyClient: OpenCameraClient = async (login, saved) => {
  // Läses först när någon tittar: paketet är stort och behövs inte på någon annan sida.
  const { EufyMega } = await import("@mega-yfue/eufy-sdk");
  type Session = Parameters<
    NonNullable<ConstructorParameters<typeof EufyMega>[0]["store"]>["save"]
  >[0];
  let session = (saved as Session | null) ?? null;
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
    // Bara videon: inga larm, ingen bevakning och ingen sökning på det lokala nätet.
    autoRealtime: false,
    pollMs: 0,
    storedSnapshotCache: false,
    noBroadcast: true,
  });
  client.on("error", () => undefined);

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
        onEnd: (listener) => {
          stream.on("error", () => listener());
          stream.on("stop", () => listener());
        },
        stop: () => stream.stop(),
      };
    },
    session: () => session,
    close: () => client.disconnect(),
  };
};
