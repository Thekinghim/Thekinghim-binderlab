/**
 * Formatet mellan servern och bildrutan "Kamera" (ren kod, delas av båda):
 * [4 byte längd, big endian][1 byte sort][innehåll]. Längden räknar sorten och innehållet.
 *
 *   0  meddelande (JSON): vilket videoformat som följer, eller varför bilden slutade
 *   1  nyckelbild (går att börja titta på)
 *   2  bild som bygger på den förra
 *   3  ljud: 16 bitar, en kanal, little endian (bara när tittaren har bett om ljud)
 */

export const MESSAGE = 0;
export const KEY_FRAME = 1;
export const DELTA_FRAME = 2;
export const SOUND = 3;

/** Längsta tillåtna del: skydd mot en trasig ström. */
export const MAX_PART = 8 * 1024 * 1024;

export type CameraMessage =
  | { readonly t: "video"; readonly codec: string }
  /** Takten för ljudet som följer. */
  | { readonly t: "ljud"; readonly rate: number }
  /** Servern slutar snart (tidsgräns): öppna en ny ström nu. */
  | { readonly t: "byt" }
  | { readonly t: "slut"; readonly error: string; readonly retry: boolean };

export function encodePart(kind: number, body: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(5 + body.byteLength);
  new DataView(out.buffer).setUint32(0, body.byteLength + 1);
  out[4] = kind;
  out.set(body, 5);
  return out;
}

export function encodeMessage(message: CameraMessage): Uint8Array<ArrayBuffer> {
  return encodePart(MESSAGE, new TextEncoder().encode(JSON.stringify(message)));
}

/** Delar upp bitarna från nätet i hela delar, oavsett var nätet klippte dem. */
export function createPartReader(onPart: (kind: number, body: Uint8Array) => void) {
  let rest: Uint8Array = new Uint8Array(0);
  return (chunk: Uint8Array): void => {
    let data = chunk;
    if (rest.byteLength > 0) {
      data = new Uint8Array(rest.byteLength + chunk.byteLength);
      data.set(rest);
      data.set(chunk, rest.byteLength);
    }
    let at = 0;
    while (data.byteLength - at >= 5) {
      const length = new DataView(data.buffer, data.byteOffset + at, 4).getUint32(0);
      if (length < 1 || length > MAX_PART) throw new Error("Trasig videoström.");
      if (data.byteLength - at < 4 + length) break;
      onPart(data[at + 4]!, data.slice(at + 5, at + 4 + length));
      at += 4 + length;
    }
    rest = data.slice(at);
  };
}

/** NAL-enheterna i en Annex B-ström (startkod 00 00 01). */
function* nalUnits(data: Uint8Array): Generator<Uint8Array> {
  let start = -1;
  for (let i = 0; i + 2 < data.length; i++) {
    if (data[i] !== 0 || data[i + 1] !== 0 || data[i + 2] !== 1) continue;
    if (start >= 0) yield data.subarray(start, i);
    start = i + 3;
    i += 2;
  }
  if (start >= 0) yield data.subarray(start);
}

const hex = (n: number) => n.toString(16).padStart(2, "0");

/**
 * Formatet som webbläsarens VideoDecoder behöver, läst ur nyckelbildens egna uppgifter (SPS).
 * null när bilden saknar dem (då väntar vi på nästa nyckelbild).
 */
export function codecString(codec: string, keyFrame: Uint8Array): string | null {
  if (codec === "h264") {
    for (const nal of nalUnits(keyFrame)) {
      if ((nal[0]! & 0x1f) === 7 && nal.length >= 4) {
        return `avc1.${hex(nal[1]!)}${hex(nal[2]!)}${hex(nal[3]!)}`;
      }
    }
    return null;
  }
  if (codec === "h265") {
    for (const nal of nalUnits(keyFrame)) {
      if (((nal[0]! >> 1) & 0x3f) !== 33) continue;
      // Ta bort skyddsbyten (00 00 03) innan fälten läses.
      const sps: number[] = [];
      for (let i = 0; i < nal.length && sps.length < 15; i++) {
        if (i >= 2 && nal[i] === 3 && nal[i - 1] === 0 && nal[i - 2] === 0) continue;
        sps.push(nal[i]!);
      }
      if (sps.length < 15) return null;
      const profile = sps[3]!;
      const space = ["", "A", "B", "C"][profile >> 6]!;
      const tier = profile & 0x20 ? "H" : "L";
      let compat = 0;
      for (let bit = 0; bit < 32; bit++) {
        if (sps[4 + (bit >> 3)]! & (0x80 >> (bit & 7))) compat = (compat | (1 << bit)) >>> 0;
      }
      const constraints = sps.slice(8, 14);
      while (constraints.length > 0 && constraints.at(-1) === 0) constraints.pop();
      return [
        "hev1",
        `${space}${profile & 0x1f}`,
        compat.toString(16),
        `${tier}${sps[14]!}`,
        ...constraints.map((c) => c.toString(16)),
      ].join(".");
    }
    return null;
  }
  return null;
}
