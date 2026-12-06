import { describe, expect, it } from "vitest";

import {
  carriedQuery,
  parseStoreShareView,
  readStoreShareParam,
  resolveStoreShareView,
  showStoreShare,
  STORE_SHARE_COOKIE,
  STORE_SHARE_HEADER,
  STORE_SHARE_PARAM,
  STORE_SHARE_SEGMENTS,
  STORE_SHARE_URL_HEADER,
  storeShareHint,
  storeShareQueryAfterSave,
  storeShareSyncAction,
  storeShareViewOf,
  withStoreShareView,
} from "./period-state";

const sp = (q: string) => new URLSearchParams(q);

describe("vyknappen Visa butikernas andel (?andel=1 eller kakan)", () => {
  it("är av som standard och på bara med ?andel=1", () => {
    expect(STORE_SHARE_PARAM).toBe("andel");
    expect(parseStoreShareView(sp(""))).toBe(false);
    expect(parseStoreShareView(sp("andel=0"))).toBe(false);
    expect(parseStoreShareView(sp("andel=1"))).toBe(true);
    expect(parseStoreShareView({ andel: "1" })).toBe(true);
    expect(readStoreShareParam(sp("andel=0"))).toBe(false);
    expect(readStoreShareParam(sp(""))).toBeNull();
  });

  it("gäller på alla sidor via kakan, och URL:en går före kakan", () => {
    expect(STORE_SHARE_COOKIE).toBe("binderlab-andel");
    expect(STORE_SHARE_HEADER).toBe("x-binderlab-andel");
    expect(storeShareViewOf(sp(""), undefined)).toBe(false);
    expect(storeShareViewOf(sp(""), "1")).toBe(true);
    expect(storeShareViewOf(sp("andel=1"), undefined)).toBe(true);
    expect(storeShareViewOf(sp("andel=0"), "1")).toBe(false);
    expect(storeShareViewOf(sp(""), "0")).toBe(false);
  });

  it("sätter och tar bort parametern utan att röra resten", () => {
    expect(withStoreShareView(sp("period=7d"), true).toString()).toBe("period=7d&andel=1");
    expect(withStoreShareView(sp("period=7d&andel=1"), false).toString()).toBe("period=7d");
  });

  it("följer med mellan sidor, som Med VMB", () => {
    expect(carriedQuery(sp("period=allt&andel=1&sort=x"))).toBe("?period=allt&andel=1");
  });

  it("dras med knappen eller vald butik, inte av ett automatfilter", () => {
    expect(showStoreShare(sp("period=allt"))).toBe(false);
    expect(showStoreShare(sp("andel=1"))).toBe(true);
    // En butiksägare drar andelen som en vald butik; inte med ett automatfilter.
    expect(showStoreShare(sp("agare=o1"))).toBe(true);
    expect(showStoreShare(sp("agare=o1&automat=m1"))).toBe(false);
    expect(showStoreShare(sp("butik=s1"))).toBe(true);
    expect(showStoreShare(sp("automat=m1"))).toBe(false);
    // Serverns läge (kakan) går in som andra argument.
    expect(showStoreShare(sp("automat=m1"), true)).toBe(true);
  });

  it("säger vad vinsten är i läget", () => {
    expect(storeShareHint(false)).toBe("Vinsten är före butikernas del");
    expect(storeShareHint(true)).toBe("Vinsten är efter butikernas del");
  });
});

describe("vyknappen följer personen mellan enheter (sparat val före kakan)", () => {
  it("adressen går först, sedan det sparade valet, sedan kakan, sist av", () => {
    expect(STORE_SHARE_URL_HEADER).toBe("x-binderlab-andel-url");
    // Datorn med kakan på, telefonen utan kaka: samma sparade val ger samma läge.
    expect(resolveStoreShareView({ url: null, saved: false, cookie: true })).toEqual({
      on: false,
      source: "profile",
    });
    expect(resolveStoreShareView({ url: null, saved: true, cookie: false })).toEqual({
      on: true,
      source: "profile",
    });
    // En delad länk med ?andel=0/1 visar det länken säger.
    expect(resolveStoreShareView({ url: false, saved: true, cookie: true })).toEqual({
      on: false,
      source: "url",
    });
    expect(resolveStoreShareView({ url: true, saved: false, cookie: false }).on).toBe(true);
    // Inget sparat val: kakan som förut, annars av.
    expect(resolveStoreShareView({ url: null, saved: null, cookie: true })).toEqual({
      on: true,
      source: "cookie",
    });
    expect(resolveStoreShareView({ url: null, saved: null, cookie: false })).toEqual({
      on: false,
      source: "default",
    });
  });

  it("Hem har två lägen: före butikernas andel och efter (det som blir kvar åt oss)", () => {
    expect(STORE_SHARE_SEGMENTS.map((x) => [x.on, x.label])).toEqual([
      [false, "Före andel"],
      [true, "Efter andel"],
    ]);
  });

  it("kakan rättas efter det sparade valet; en gammal kaka utan sparat val sparas en gång", () => {
    expect(storeShareSyncAction(true, true)).toEqual({ kind: "none" });
    expect(storeShareSyncAction(false, false)).toEqual({ kind: "none" });
    expect(storeShareSyncAction(false, true)).toEqual({ kind: "cookie", on: false });
    expect(storeShareSyncAction(true, false)).toEqual({ kind: "cookie", on: true });
    expect(storeShareSyncAction(null, true)).toEqual({ kind: "save", on: true });
    expect(storeShareSyncAction(null, false)).toEqual({ kind: "none" });
  });
});

describe("vyknappen när valet inte kunde sparas på personen", () => {
  it("adressen säger läget uttryckligen, så att det sparade valet inte tar över (av → ?andel=0)", () => {
    // Sparat val "på", personen väljer "av" men sparandet misslyckas: utan ?andel=0 skulle
    // servern räkna med det sparade valet (på) medan knappen visar av.
    const off = storeShareQueryAfterSave(new URLSearchParams("period=30d"), false, false);
    expect(off?.toString()).toBe("period=30d&andel=0");
    expect(
      resolveStoreShareView({ url: readStoreShareParam(off!), saved: true, cookie: false }).on,
    ).toBe(false);
    const on = storeShareQueryAfterSave(new URLSearchParams(""), true, false);
    expect(on?.toString()).toBe("andel=1");
  });
  it("sparat: ?andel tas bort (personens val gäller), annars bara omräkning (null)", () => {
    expect(
      storeShareQueryAfterSave(new URLSearchParams("andel=0&period=7d"), true, true)?.toString(),
    ).toBe("period=7d");
    expect(storeShareQueryAfterSave(new URLSearchParams("period=7d"), true, true)).toBeNull();
  });
});
