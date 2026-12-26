/**
 * Spelar kamerans ljud (PCM från servern). Delarna läggs efter varandra med en liten buffert, så
 * att ett ojämnt nät inte hackar. Släpar ljudet efter bilden hoppar det ikapp.
 */

const BUFFER_S = 0.25;
const MAX_LAG_S = 1.2;

export interface CameraSound {
  play(samples: Uint8Array, rate: number): void;
  stop(): void;
}

/** När nästa del ska börja, eller null när den ska hoppas över (för mycket i kö). */
export function nextStart(now: number, planned: number): number | null {
  if (planned < now + 0.02) return now + BUFFER_S;
  return planned - now > MAX_LAG_S ? null : planned;
}

/** Måste anropas direkt i ett tryck: telefonen tillåter inte ljud annars. */
export function openSound(): CameraSound | null {
  if (typeof AudioContext === "undefined") return null;
  // iPhone: hörs också när ljudknappen på sidan står på tyst, som en film.
  const session = (navigator as { audioSession?: { type: string } }).audioSession;
  if (session) session.type = "playback";
  const context = new AudioContext();
  void context.resume();
  let planned = 0;
  return {
    play(bytes, rate) {
      const count = bytes.byteLength >> 1;
      if (count === 0 || context.state === "closed") return;
      const start = nextStart(context.currentTime, planned);
      if (start === null) return;
      const view = new DataView(bytes.buffer, bytes.byteOffset, count * 2);
      const buffer = context.createBuffer(1, count, rate);
      const channel = buffer.getChannelData(0);
      for (let i = 0; i < count; i++) channel[i] = view.getInt16(i * 2, true) / 32768;
      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      source.start(start);
      planned = start + buffer.duration;
    },
    stop() {
      if (session) session.type = "auto";
      void context.close().catch(() => undefined);
    },
  };
}
