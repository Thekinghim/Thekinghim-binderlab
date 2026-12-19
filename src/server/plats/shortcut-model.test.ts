import { describe, expect, it } from "vitest";

import {
  generateShortcutKey,
  hashShortcutKey,
  isShortcutKey,
  parseShortcutBody,
  sameHash,
} from "./shortcut-model";

const NOW = new Date("2026-06-10T12:00:00Z");

describe("genvägsnyckel", () => {
  it("är slumpad, börjar med blg_ och bara hashen sparas", () => {
    const a = generateShortcutKey();
    const b = generateShortcutKey();
    expect(a.key).not.toBe(b.key);
    expect(isShortcutKey(a.key)).toBe(true);
    expect(a.hash).toBe(hashShortcutKey(a.key));
    expect(a.hash).not.toContain(a.key);
    expect(a.key.startsWith(a.prefix)).toBe(true);
    expect(sameHash(a.hash, a.hash)).toBe(true);
    expect(sameHash(a.hash, b.hash)).toBe(false);
    expect(isShortcutKey("blg_kort")).toBe(false);
    expect(isShortcutKey(42)).toBe(false);
  });
});

describe("parseShortcutBody", () => {
  const key = generateShortcutKey().key;

  it("läser tal och text med decimalkomma", () => {
    expect(parseShortcutBody({ nyckel: key, lat: 57.7, lng: "11,97" }, NOW)?.fix).toMatchObject({
      latitude: 57.7,
      longitude: 11.97,
      recordedAt: NOW,
    });
  });

  it("avvisar fel nyckel, saknad, orimlig eller 0,0-plats", () => {
    expect(parseShortcutBody(null, NOW)).toBeNull();
    expect(parseShortcutBody([], NOW)).toBeNull();
    expect(parseShortcutBody({ nyckel: "x", lat: 57, lng: 11 }, NOW)).toBeNull();
    expect(parseShortcutBody({ nyckel: key, lat: 57 }, NOW)).toBeNull();
    expect(parseShortcutBody({ nyckel: key, lat: 91, lng: 11 }, NOW)).toBeNull();
    expect(parseShortcutBody({ nyckel: key, lat: 0, lng: 0 }, NOW)).toBeNull();
    expect(parseShortcutBody({ nyckel: key, lat: "57.7abc", lng: 11 }, NOW)).toBeNull();
  });
});
