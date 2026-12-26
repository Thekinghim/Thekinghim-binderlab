import { AudioData, AudioEncoder } from "@napi-rs/webcodecs";
import { expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { adtsInfo, alaw, openAudio } from "./audio";

const RATE = 16_000;

async function tone(): Promise<Uint8Array[]> {
  const parts: Uint8Array[] = [];
  const encoder = new AudioEncoder({
    output: (chunk) => {
      const b = new Uint8Array(chunk.byteLength);
      chunk.copyTo(b);
      parts.push(b);
    },
    error: (e) => {
      throw e;
    },
  });
  encoder.configure({
    codec: "mp4a.40.2",
    sampleRate: RATE,
    numberOfChannels: 1,
    bitrate: 32_000,
    aac: { format: "adts" },
  } as Parameters<typeof encoder.configure>[0]);
  const data = Float32Array.from({ length: RATE }, (_, i) => 0.5 * Math.sin(i / 6));
  encoder.encode(
    new AudioData({
      format: "f32",
      sampleRate: RATE,
      numberOfFrames: RATE,
      numberOfChannels: 1,
      timestamp: 0,
      data,
    }),
  );
  await encoder.flush();
  encoder.close();
  return parts;
}

it("A-lag blir 16 bitar", () => {
  expect([0xd5, 0x55, 0xaa, 0x2a].map(alaw)).toEqual([8, -8, 32256, -32256]);
});

it("AAC packas upp till en sekund ljud, också med en trasig del i mitten", async () => {
  const parts = await tone();
  expect(adtsInfo(parts[0]!)).toEqual({ rate: RATE, channels: 1 });
  expect(adtsInfo(new Uint8Array(20))).toBeNull();
  let samples = 0;
  let peak = 0;
  const audio = await openAudio((pcm, rate) => {
    expect(rate).toBe(RATE);
    samples += pcm.length;
    for (const v of pcm) peak = Math.max(peak, Math.abs(v));
  });
  for (const [i, data] of parts.entries()) {
    if (i === 8) audio.push({ codec: "aac-lc", data: new Uint8Array(40) });
    audio.push({ codec: "aac-lc", data });
    await new Promise((r) => setTimeout(r, 5));
  }
  await new Promise((r) => setTimeout(r, 100));
  audio.close();
  expect(samples).toBeGreaterThan(RATE * 0.8);
  expect(peak).toBeGreaterThan(10_000);
});
