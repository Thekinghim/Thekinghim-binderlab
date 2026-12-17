import { createHash, generateKeyPairSync, sign } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  canonical,
  CROCKFORD,
  fingerprint,
  formatPairingCode,
  generatePairingCode,
  hashPairingCode,
  keyCodeOf,
  normalizePairingCode,
  p256KeyOf,
  pairingQrPayload,
  pathAndQueryOf,
  sha256Hex,
  verifySignature,
} from "./signature";

function p256() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return { spki: publicKey.export({ format: "der", type: "spki" }), privateKey };
}

const parts = {
  method: "POST",
  pathAndQuery: "/api/automat/v1/events",
  ts: 1_765_900_000_000,
  nonce: "abcdefghijklmnop",
  bodySha256: sha256Hex('{"events":[]}'),
  deviceId: "11111111-1111-4111-8111-111111111111",
};

describe("canonical", () => {
  it("är raderna i ordning med BLA1 först", () => {
    expect(canonical({ ...parts, method: "post" }).split("\n")).toEqual([
      "BLA1",
      "POST",
      "/api/automat/v1/events",
      "1765900000000",
      "abcdefghijklmnop",
      parts.bodySha256,
      parts.deviceId,
    ]);
  });

  it("tar sökväg och fråga, inte värden", () => {
    expect(pathAndQueryOf("https://x.example/api/automat/v1/config?have=3")).toBe(
      "/api/automat/v1/config?have=3",
    );
  });
});

describe("verifySignature (ECDSA P-256, SHA256withECDSA, DER)", () => {
  const { spki, privateKey } = p256();
  const text = canonical(parts);
  const sig = sign("sha256", Buffer.from(text), { key: privateKey, dsaEncoding: "der" }).toString(
    "base64",
  );

  it("godtar en riktig signatur", () => {
    expect(verifySignature(spki, text, sig)).toBe(true);
  });

  it("avvisar ändrad sökväg, kropp, tid och enhet", () => {
    expect(
      verifySignature(spki, canonical({ ...parts, pathAndQuery: "/api/automat/v1/pair" }), sig),
    ).toBe(false);
    expect(verifySignature(spki, canonical({ ...parts, bodySha256: sha256Hex("{}") }), sig)).toBe(
      false,
    );
    expect(verifySignature(spki, canonical({ ...parts, ts: parts.ts + 1 }), sig)).toBe(false);
    expect(verifySignature(spki, canonical({ ...parts, deviceId: "pair" }), sig)).toBe(false);
  });

  it("avvisar en annan nyckel och skräp", () => {
    expect(verifySignature(p256().spki, text, sig)).toBe(false);
    expect(verifySignature(spki, text, "inte base64!")).toBe(false);
    expect(verifySignature(spki, text, "")).toBe(false);
    expect(verifySignature(new Uint8Array([1, 2, 3]), text, sig)).toBe(false);
  });

  it("godtar bara P-256 (inte P-384, Ed25519 eller RSA)", () => {
    const p384 = generateKeyPairSync("ec", { namedCurve: "P-384" });
    const p384Spki = p384.publicKey.export({ format: "der", type: "spki" });
    const p384Sig = sign("sha256", Buffer.from(text), {
      key: p384.privateKey,
      dsaEncoding: "der",
    }).toString("base64");
    expect(p256KeyOf(p384Spki)).toBeNull();
    expect(verifySignature(p384Spki, text, p384Sig)).toBe(false);

    const ed = generateKeyPairSync("ed25519");
    const edSpki = ed.publicKey.export({ format: "der", type: "spki" });
    expect(p256KeyOf(edSpki)).toBeNull();
    expect(
      verifySignature(
        edSpki,
        text,
        sign(null, Buffer.from(text), ed.privateKey).toString("base64"),
      ),
    ).toBe(false);

    const rsa = generateKeyPairSync("rsa", { modulusLength: 1024 });
    expect(p256KeyOf(rsa.publicKey.export({ format: "der", type: "spki" }))).toBeNull();
    expect(p256KeyOf(spki)).not.toBeNull();
  });
});

describe("nyckelkoden", () => {
  it("är de första 30 bitarna i Crockford base32", () => {
    expect(keyCodeOf("0".repeat(64))).toBe("000000");
    expect(keyCodeOf("f".repeat(64))).toBe("ZZZZZZ");
    // 0x08421084 → 00001 00001 00001 00001 00001 00001 (30 bitar) 00
    expect(keyCodeOf(`08421084${"0".repeat(56)}`)).toBe("111111");
  });

  it("räknas på sha256 av SPKI", () => {
    const { spki } = p256();
    const fp = fingerprint(spki);
    expect(fp).toBe(createHash("sha256").update(spki).digest("hex"));
    const code = keyCodeOf(fp);
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{6}$/);
  });

  it("kastar för ett ogiltigt fingeravtryck", () => {
    expect(() => keyCodeOf("xyz")).toThrow();
  });
});

describe("kopplingskoden", () => {
  it("är 8 tecken Crockford och visas XXXX-XXXX", () => {
    const code = generatePairingCode();
    expect(code).toHaveLength(8);
    for (const c of code) expect(CROCKFORD).toContain(c);
    expect(formatPairingCode("K7Q2M9XA")).toBe("K7Q2-M9XA");
  });

  it("använder alla 40 bitarna", () => {
    expect(generatePairingCode(() => new Uint8Array(5))).toBe("00000000");
    expect(generatePairingCode(() => new Uint8Array(5).fill(255))).toBe("ZZZZZZZZ");
  });

  it("normaliseras: versaler, utan bindestreck, O → 0 och I/L → 1", () => {
    expect(normalizePairingCode("k7q2-m9xa")).toBe("K7Q2M9XA");
    expect(normalizePairingCode(" OIL0 1234 ")).toBe("01101234");
    expect(normalizePairingCode("K7Q2-M9X")).toBeNull();
    expect(normalizePairingCode("K7Q2-M9XU")).toBeNull();
    expect(normalizePairingCode(42)).toBeNull();
  });

  it("hashas med ett prefix och ger en QR-adress", () => {
    expect(hashPairingCode("K7Q2M9XA")).toBe(sha256Hex("binderlab-automat-pair:K7Q2M9XA"));
    expect(hashPairingCode("K7Q2M9XA")).not.toBe(sha256Hex("K7Q2M9XA"));
    expect(pairingQrPayload("https://app.example", "K7Q2M9XA")).toBe(
      "binderlab-automat://pair?u=https%3A%2F%2Fapp.example&c=K7Q2M9XA",
    );
  });
});
