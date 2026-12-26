/**
 * Livebilden: servern ansluter till kameran när någon tittar och skickar videon vidare som den
 * är (ingen omkodning, inget sparas). Slutar när tittaren stänger eller när tiden är ute; då
 * öppnar bildrutan en ny ström strax innan, så att bilden fortsätter.
 */

import "server-only";

import type { Viewer } from "@/server/data/core/loaders";

import { openEufyClient, type CameraClient, type OpenCameraClient } from "./eufy";
import { openAudio } from "./audio";
import {
  codecString,
  DELTA_FRAME,
  encodeMessage,
  encodePart,
  KEY_FRAME,
  type CameraMessage,
  SOUND,
} from "./protocol";
import { cameraStateFor, readLogin, readSecret, saveSecretAfter } from "./store";

/** Routens gräns är 300 s: be om ett byte i god tid och sluta själv före gränsen. */
export const SWITCH_AFTER_MS = 255_000;
export const STOP_AFTER_MS = 285_000;
/** Så länge väntar vi på första bilden. */
export const START_TIMEOUT_MS = 40_000;
/** Köad video när tittarens nät är långsamt (byte). Över gränsen hoppar vi till nästa nyckelbild. */
const MAX_QUEUED = 2_000_000;

const NOT_STARTED = "Kameran svarade inte. Kontrollera att den har ström och wifi.";
const LOGIN_NEEDED = "Eufy vill att du loggar in igen. Tryck på Byt konto.";

export interface LiveDeps {
  readonly open?: OpenCameraClient;
  readonly switchAfterMs?: number;
  readonly stopAfterMs?: number;
  readonly startTimeoutMs?: number;
  /** Skicka ljudet också. */
  readonly sound?: boolean;
}

/** Strömmen till bildrutan. Kastar AuthorizationError innan något börjar. null = ingen kamera. */
export async function openLiveFor(
  viewer: Viewer,
  machineId: string,
  signal: AbortSignal,
  deps: LiveDeps = {},
): Promise<ReadableStream<Uint8Array> | null> {
  const orgId = viewer.organization.id;
  const state = await cameraStateFor(viewer, machineId);
  const login = await readLogin(orgId);
  const serial = state.serial;
  if (!login || !serial) return null;

  const stop = new AbortController();
  signal.addEventListener("abort", () => stop.abort(), { once: true });
  if (signal.aborted) stop.abort();

  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        void run(controller).catch(() => undefined);
      },
      cancel() {
        stop.abort();
      },
    },
    { highWaterMark: MAX_QUEUED, size: (chunk) => chunk?.byteLength ?? 0 },
  );

  async function run(controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> {
    let client: CameraClient | null = null;
    let savedSession: object | null = null;
    let halted = false;
    let audio: Awaited<ReturnType<typeof openAudio>> | null = null;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const send = (part: Uint8Array) => {
      if (!stop.signal.aborted) controller.enqueue(part);
    };
    let end: CameraMessage | null = null;
    try {
      const session = await readSecret(orgId, "session");
      // Eufy kräver en människa: försök inte igen av oss själva (varje försök kan skicka en ny
      // kod eller spärra kontot). Byt konto (connect.ts) sparar en ny session.
      if (session.stopp === true) {
        end = { t: "slut", error: LOGIN_NEEDED, retry: false };
        return;
      }
      savedSession = Object.keys(session).length > 0 ? session : null;
      client = await (deps.open ?? openEufyClient)(login!, savedSession);
      const step = await client.login();
      if (step.status !== "ok") {
        halted = true;
        end = { t: "slut", error: LOGIN_NEEDED, retry: false };
        return;
      }
      if (deps.sound) {
        let rate = 0;
        // Bilden går före: ljudet släpps när nätet är långsamt, och fel i ljudet stoppar inget.
        audio = await openAudio((samples, hz) => {
          if (stop.signal.aborted || (controller.desiredSize ?? 0) <= 0) return;
          if (hz !== rate) {
            rate = hz;
            send(encodeMessage({ t: "ljud", rate }));
          }
          const body = new Uint8Array(samples.length * 2);
          const view = new DataView(body.buffer);
          samples.forEach((v, i) => view.setInt16(i * 2, v, true));
          send(encodePart(SOUND, body));
        }).catch(() => null);
      }
      const live = await client.live(serial!, stop.signal);
      if (audio) live.onAudio(audio.push);
      await new Promise<void>((resolve) => {
        let codec = "";
        let waitForKey = true;
        const first = setTimeout(() => {
          end = { t: "slut", error: NOT_STARTED, retry: true };
          resolve();
        }, deps.startTimeoutMs ?? START_TIMEOUT_MS);
        timers.push(
          first,
          setTimeout(
            () => send(encodeMessage({ t: "byt" })),
            deps.switchAfterMs ?? SWITCH_AFTER_MS,
          ),
          setTimeout(resolve, deps.stopAfterMs ?? STOP_AFTER_MS),
        );
        stop.signal.addEventListener("abort", () => resolve(), { once: true });
        if (stop.signal.aborted) resolve();
        live.onEnd(() => {
          end ??= {
            t: "slut",
            error: codec ? "Kameran slutade skicka." : NOT_STARTED,
            retry: true,
          };
          resolve();
        });
        live.onFrame((frame) => {
          if (stop.signal.aborted) return;
          if (frame.keyframe) {
            const next = codecString(frame.codec, frame.data);
            if (next && next !== codec) {
              codec = next;
              clearTimeout(first);
              send(encodeMessage({ t: "video", codec }));
            }
          }
          if (!codec) return;
          // Långsamt nät: släpp bilder tills kön är tom och börja om på en nyckelbild.
          if ((controller.desiredSize ?? 0) <= 0) waitForKey = true;
          if (waitForKey && (!frame.keyframe || (controller.desiredSize ?? 0) <= 0)) return;
          waitForKey = false;
          send(encodePart(frame.keyframe ? KEY_FRAME : DELTA_FRAME, frame.data));
        });
      });
      live.stop();
    } catch (error) {
      halted = error instanceof Error && error.name === "SessionExpiredError";
      end = halted
        ? { t: "slut", error: LOGIN_NEEDED, retry: false }
        : { t: "slut", error: NOT_STARTED, retry: true };
    } finally {
      timers.forEach(clearTimeout);
      audio?.close();
      try {
        if (end) send(encodeMessage(end));
        if (!stop.signal.aborted) controller.close();
      } catch {
        // Tittaren har redan stängt.
      }
      stop.abort();
      const session = halted ? { stopp: true } : (client?.session() ?? null);
      if (session && JSON.stringify(session) !== JSON.stringify(savedSession)) {
        await saveSecretAfter(orgId, "session", session, {
          login: login!,
          saved: savedSession ?? {},
        }).catch(() => undefined);
      }
      await client?.close().catch(() => undefined);
    }
  }
}
