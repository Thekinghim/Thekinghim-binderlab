/**
 * Spelar upp livebilden på en canvas med webbläsarens egen VideoDecoder. Strömmen från servern
 * har en tidsgräns: strax innan ("byt") öppnas en ny vid sidan av, och bilden går över till den
 * när den har börjat, så att tittaren inte märker bytet.
 */

import {
  createPartReader,
  DELTA_FRAME,
  KEY_FRAME,
  MESSAGE,
  SOUND,
  type CameraMessage,
} from "@/server/kamera/protocol";

export type PlayerState = "ansluter" | "live" | "ateransluter";

export interface PlayerEvents {
  onState(state: PlayerState): void;
  /** Det går inte att fortsätta: säg varför. */
  onFailed(error: string): void;
  /** Strömmen som visas nu har ljud, och ljudet har börjat komma. */
  onSound(): void;
}

export const UNSUPPORTED =
  "Webbläsaren kan inte visa livebilden. Uppdatera telefonen eller prova Chrome.";
const LOST = "Kontakten med kameran bröts. Tryck på Visa live för att försöka igen.";
/** Så många gånger i rad försöker vi utan att en enda bild har kommit. */
const MAX_TRIES = 3;

/** Var ljudet spelas. null = strömmen hämtas utan ljud. */
export type SoundTarget = { play(samples: Uint8Array, rate: number): void } | null;

export function playCamera(url: string, canvas: HTMLCanvasElement, events: PlayerEvents) {
  let stopped = false;
  let tries = 0;
  let sound: SoundTarget = null;
  let heard = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  /** Strömmen som ritar just nu. Bara den, eller en nyare, får rita. */
  let shown = 0;
  let newest = 0;
  const open = new Map<number, AbortController>();
  const context = canvas.getContext("2d");

  const stopAll = () => {
    stopped = true;
    clearTimeout(retryTimer);
    for (const c of open.values()) c.abort();
    open.clear();
  };
  const fail = (error: string) => {
    if (stopped) return;
    stopAll();
    events.onFailed(error);
  };

  const draw = (id: number, frame: VideoFrame) => {
    if (!stopped && id >= shown) {
      if (id > shown) {
        // En ny ström har tagit över: stäng de äldre.
        shown = id;
        for (const [other, c] of open) {
          if (other < id) {
            c.abort();
            open.delete(other);
          }
        }
        tries = 0;
        events.onState("live");
      }
      if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
        canvas.width = frame.displayWidth;
        canvas.height = frame.displayHeight;
      }
      context?.drawImage(frame, 0, 0);
    }
    frame.close();
  };

  const start = async (): Promise<void> => {
    if (stopped) return;
    const id = ++newest;
    const abort = new AbortController();
    open.set(id, abort);
    let decoder: VideoDecoder | null = null;
    let needKey = true;
    let clock = 0;
    let rate = 0;
    /** Meddelandena hanteras i ordning, också medan formatet kontrolleras. */
    let ended: { error: string; retry: boolean } | null = null;
    const queue: { kind: number; body: Uint8Array }[] = [];

    const handle = async ({ kind, body }: { kind: number; body: Uint8Array }) => {
      if (kind === MESSAGE) {
        const message = JSON.parse(new TextDecoder().decode(body)) as CameraMessage;
        if (message.t === "video") {
          const config: VideoDecoderConfig = { codec: message.codec, optimizeForLatency: true };
          const { supported } = await VideoDecoder.isConfigSupported(config);
          if (!supported) return fail(UNSUPPORTED);
          if (abort.signal.aborted) return;
          decoder ??= new VideoDecoder({
            output: (frame) => draw(id, frame),
            // Trasig bild: strömmen avslutas och en ny börjar.
            error: () => abort.abort(),
          });
          decoder.configure(config);
          needKey = true;
        } else if (message.t === "ljud") {
          rate = message.rate;
        } else if (message.t === "byt") {
          void start();
        } else {
          ended = message;
        }
        return;
      }
      if (kind === SOUND) {
        // Bara från strömmen som syns, så att två aldrig hörs samtidigt.
        if (sound && rate > 0 && id === shown) {
          sound.play(body, rate);
          if (!heard) {
            heard = true;
            events.onSound();
          }
        }
        return;
      }
      if (kind !== KEY_FRAME && kind !== DELTA_FRAME) return;
      if (!decoder || decoder.state !== "configured") return;
      // Telefonen hinner inte med: hoppa till nästa nyckelbild i stället för att släpa efter.
      if (decoder.decodeQueueSize > 45) needKey = true;
      if (needKey && kind !== KEY_FRAME) return;
      needKey = false;
      decoder.decode(
        new EncodedVideoChunk({
          type: kind === KEY_FRAME ? "key" : "delta",
          timestamp: (clock += 1_000),
          data: body as Uint8Array<ArrayBuffer>,
        }),
      );
    };

    try {
      const response = await fetch(sound ? `${url}?ljud=1` : url, {
        signal: abort.signal,
        cache: "no-store",
      });
      if (!response.ok || !response.body || response.redirected) {
        const text = response.redirected
          ? "Du har loggats ut. Ladda om sidan."
          : ((await response.json().catch(() => null)) as { error?: string } | null)?.error;
        return fail(text ?? LOST);
      }
      const read = createPartReader((kind, body) => queue.push({ kind, body }));
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        read(value);
        for (let part = queue.shift(); part; part = queue.shift()) await handle(part);
      }
      if (decoder && (decoder as VideoDecoder).state === "configured") {
        await (decoder as VideoDecoder).flush().catch(() => undefined);
      }
    } catch {
      // Avbrutet nät eller en ström vi själva stängde.
    }
    if (decoder && (decoder as VideoDecoder).state !== "closed") (decoder as VideoDecoder).close();
    const replaced = !open.has(id);
    open.delete(id);
    // En nyare ström är redan igång: då är det här slutet väntat.
    if (stopped || replaced || newest > id) return;
    const reason = ended as { error: string; retry: boolean } | null;
    if (reason && !reason.retry) return fail(reason.error);
    if (++tries >= MAX_TRIES) return fail(reason?.error ?? LOST);
    events.onState(shown > 0 ? "ateransluter" : "ansluter");
    retryTimer = setTimeout(() => void start(), 1_500 * tries);
  };

  if (typeof VideoDecoder === "undefined" || !context) {
    fail(UNSUPPORTED);
  } else {
    events.onState("ansluter");
    void start();
  }
  return {
    stop: stopAll,
    /** Byter till en ström med eller utan ljud. Bilden rullar på under tiden. */
    setSound(target: SoundTarget) {
      sound = target;
      heard = false;
      if (!stopped && shown > 0) void start();
    },
  };
}
