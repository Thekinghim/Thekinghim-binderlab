/**
 * Packar upp kamerans ljud till vanlig PCM (16 bitar, en kanal). Kameran skickar AAC-LC, AAC-ELD
 * eller G.711, och det mittersta klarar inga webbläsare. Ljudet finns bara i minnet medan det
 * skickas vidare till den som lyssnar.
 */

import "server-only";

import type { AudioDecoder } from "@napi-rs/webcodecs";

import type { AudioFrame } from "./eufy";

/** Så många trasiga delar i rad innan ljudet ges upp. */
const MAX_ERRORS = 20;

/** G.711 A-lag till 16 bitar. */
export function alaw(byte: number): number {
  const v = byte ^ 0x55;
  const exponent = (v >> 4) & 7;
  const mantissa = ((v & 0x0f) << 4) + 8;
  const size = exponent === 0 ? mantissa : (mantissa + 0x100) << (exponent - 1);
  return v & 0x80 ? size : -size;
}

const RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000];

/** Takten och kanalerna i en ADTS-del (AAC-LC). */
export function adtsInfo(data: Uint8Array): { rate: number; channels: number } | null {
  if (data.length < 7 || data[0] !== 0xff || (data[1]! & 0xf6) !== 0xf0) return null;
  const rate = RATES[(data[2]! >> 2) & 0x0f];
  const channels = ((data[2]! & 1) << 2) | (data[3]! >> 6);
  return rate ? { rate, channels: channels || 1 } : null;
}

const toInt16 = (v: number) => Math.round(Math.max(-1, Math.min(1, v)) * 32767);

/** `onPcm` får ljudet i ordning. Fel i en del av ljudet stoppar aldrig bilden. */
export async function openAudio(onPcm: (samples: Int16Array, rate: number) => void) {
  const { AudioDecoder: Decoder, EncodedAudioChunk } = await import("@napi-rs/webcodecs");
  let decoder: AudioDecoder | null = null;
  let errors = 0;
  let clock = 0;
  let closed = false;

  const close = () => {
    if (decoder && decoder.state !== "closed") decoder.close();
    decoder = null;
  };
  const open = (frame: AudioFrame): AudioDecoder | null => {
    const eld = frame.codec === "aac-eld";
    const info = eld ? { rate: 16_000, channels: 1 } : adtsInfo(frame.data);
    if (!info || (eld && !frame.config)) return null;
    const made = new Decoder({
      output: (audio) => {
        errors = 0;
        const plane = new Float32Array(audio.numberOfFrames);
        audio.copyTo(plane, { planeIndex: 0, format: "f32-planar" });
        if (!closed) onPcm(Int16Array.from(plane, toInt16), audio.sampleRate);
        audio.close();
      },
      error: () => {
        errors++;
      },
    });
    made.configure({
      codec: eld ? "mp4a.40.39" : "mp4a.40.2",
      sampleRate: info.rate,
      numberOfChannels: info.channels,
      ...(eld ? { description: Uint8Array.from(frame.config!) } : {}),
    });
    return made;
  };

  return {
    push(frame: AudioFrame): void {
      if (closed || errors >= MAX_ERRORS) return;
      if (frame.codec === "g711a") {
        onPcm(Int16Array.from(frame.data, alaw), 8_000);
        return;
      }
      try {
        if (!decoder || decoder.state !== "configured") {
          close();
          decoder = open(frame);
        }
        decoder?.decode(
          new EncodedAudioChunk({
            type: "key",
            timestamp: (clock += 30_000),
            data: Uint8Array.from(frame.data),
          }),
        );
      } catch {
        errors++;
        close();
      }
    },
    close(): void {
      closed = true;
      close();
    },
  };
}
