import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { codecString, createPartReader, encodeMessage, encodePart, KEY_FRAME } from "./protocol";

const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex.replace(/\s/g, ""), "hex"));

describe("formatet mellan servern och bildrutan", () => {
  it("delarna blir hela oavsett hur nätet klipper dem", () => {
    const stream = Buffer.concat([
      encodeMessage({ t: "video", codec: "avc1.4d401e" }),
      encodePart(KEY_FRAME, bytes("00 00 01 65 aa bb")),
      encodePart(KEY_FRAME, new Uint8Array(0)),
    ]);
    for (const size of [1, 2, 3, 5, 7, 1000]) {
      const parts: [number, string][] = [];
      const read = createPartReader((kind, body) =>
        parts.push([kind, Buffer.from(body).toString("hex")]),
      );
      for (let i = 0; i < stream.length; i += size) read(stream.subarray(i, i + size));
      expect(parts.map((p) => p[0])).toEqual([0, 1, 1]);
      expect(parts[1]![1]).toBe("00000165aabb");
    }
  });

  it("en trasig längd stoppas", () => {
    expect(() => createPartReader(() => undefined)(bytes("ff ff ff ff 01"))).toThrow();
    expect(() => createPartReader(() => undefined)(bytes("00 00 00 00 01"))).toThrow();
  });
});

describe("codecString", () => {
  it("H.264: läses ur bildens SPS", () => {
    const video = readFileSync("test/fixtures/kamera.h264");
    expect(codecString("h264", video)).toMatch(/^avc1\.4d[0-9a-f]{4}$/);
    expect(codecString("h264", bytes("00 00 00 01 65 88 84"))).toBeNull();
  });

  it("H.265 (Main, nivå 4.0) med skyddsbyten", () => {
    // SPS: Main, kompatibel 0x60000000, begränsning 0x90, nivå 120.
    const sps = "00 00 00 01 42 01 01 01 60 00 00 03 00 90 00 00 03 00 00 03 00 78 a0";
    expect(codecString("h265", bytes(sps))).toBe("hev1.1.6.L120.90");
    expect(codecString("h265", bytes("00 00 00 01 26 01 af"))).toBeNull();
  });

  it("okända format spelas inte", () => {
    expect(codecString("av1", bytes("00 00 01 67 4d 40 1e"))).toBeNull();
  });
});
