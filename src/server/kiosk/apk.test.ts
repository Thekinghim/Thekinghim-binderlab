import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { ApkError, inspectApk, parseBinaryManifest } from "./apk";
import { buildApk, buildBinaryManifest } from "./testing/apk-builder";

const CERT = Buffer.from("30820123-lattcertifikat-for-testerna-0123456789", "latin1");
const certSha = createHash("sha256").update(CERT).digest("hex");

describe("parseBinaryManifest", () => {
  it("läser paketnamn, versionCode och versionName (UTF-8)", () => {
    const m = buildBinaryManifest({
      packageName: "se.binderlab.automat",
      versionCode: 12,
      versionName: "0.3.0",
    });
    expect(parseBinaryManifest(m)).toEqual({
      packageName: "se.binderlab.automat",
      versionCode: 12,
      versionName: "0.3.0",
    });
  });

  it("läser en strängpool i UTF-16 (som aapt)", () => {
    const m = buildBinaryManifest({
      packageName: "se.binderlab.automat",
      versionCode: 2_000_001,
      versionName: "2.0.0-rc1",
      utf16: true,
    });
    expect(parseBinaryManifest(m)).toMatchObject({
      versionCode: 2_000_001,
      versionName: "2.0.0-rc1",
    });
  });

  it("nekar ett manifest som inte börjar med <manifest>", () => {
    const m = buildBinaryManifest({
      packageName: "x.y",
      versionCode: 1,
      versionName: "1",
      rootName: "application",
    });
    expect(() => parseBinaryManifest(m)).toThrow(ApkError);
  });

  it("nekar text-XML och avklippta filer utan att läsa utanför bufferten", () => {
    expect(() => parseBinaryManifest(Buffer.from('<manifest package="x"/>'))).toThrow(ApkError);
    const m = buildBinaryManifest({
      packageName: "se.binderlab.automat",
      versionCode: 3,
      versionName: "1",
    });
    for (const cut of [10, 40, 100, m.length - 5]) {
      expect(() => parseBinaryManifest(m.subarray(0, cut))).toThrow(ApkError);
    }
  });
});

describe("inspectApk", () => {
  it.each([
    ["v2, lagrat", "v2", false],
    ["v2, packat", "v2", true],
    ["v3, packat", "v3", true],
  ] as const)("%s: version, signerare och filens sha256", (_l, scheme, deflate) => {
    const apk = buildApk({
      packageName: "se.binderlab.automat",
      versionCode: 7,
      versionName: "0.2.1",
      cert: CERT,
      scheme,
      deflate,
    });
    const info = inspectApk(apk);
    expect(info).toEqual({
      packageName: "se.binderlab.automat",
      versionCode: 7,
      versionName: "0.2.1",
      signerSha256: certSha,
      signatureScheme: scheme,
      sha256: createHash("sha256").update(apk).digest("hex"),
      sizeBytes: apk.length,
    });
  });

  it("en annan signerare ger ett annat certifikat-sha256", () => {
    const a = inspectApk(
      buildApk({ packageName: "p.q", versionCode: 1, versionName: "1", cert: CERT }),
    );
    const b = inspectApk(
      buildApk({
        packageName: "p.q",
        versionCode: 1,
        versionName: "1",
        cert: Buffer.from(`${"x".repeat(40)}annan`),
      }),
    );
    expect(a.signerSha256).not.toBe(b.signerSha256);
  });

  it("nekar en APK utan v2/v3-signatur, utan manifest och en fil som inte är en ZIP", () => {
    expect(() =>
      inspectApk(
        buildApk({
          packageName: "p.q",
          versionCode: 1,
          versionName: "1",
          cert: CERT,
          unsigned: true,
        }),
      ),
    ).toThrow(/saknar signatur/);
    expect(() =>
      inspectApk(
        buildApk({
          packageName: "p.q",
          versionCode: 1,
          versionName: "1",
          cert: CERT,
          noManifest: true,
        }),
      ),
    ).toThrow(/AndroidManifest.xml saknas/);
    expect(() => inspectApk(Buffer.alloc(4096, 1))).toThrow(/inte en APK/);
  });

  it("en trasig fil (sönderklippt eller med ändrade bytes) ger ApkError, aldrig ett annat fel", () => {
    const apk = buildApk({
      packageName: "se.binderlab.automat",
      versionCode: 9,
      versionName: "1",
      cert: CERT,
      deflate: true,
    });
    for (let i = 0; i < apk.length; i += 7) {
      const bad = Buffer.from(apk);
      bad[i] = bad[i]! ^ 0xff;
      try {
        inspectApk(bad);
      } catch (error) {
        expect(error).toBeInstanceOf(ApkError);
      }
    }
    for (const cut of [120, 300, apk.length - 30]) {
      expect(() => inspectApk(apk.subarray(0, cut))).toThrow(ApkError);
    }
  });
});
