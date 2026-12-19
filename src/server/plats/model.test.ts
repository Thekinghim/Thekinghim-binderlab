import { describe, expect, it } from "vitest";

import {
  generateLocationToken,
  hashLocationToken,
  initials,
  locationTokenFromHeader,
  ownTracksConfigLink,
  ownTracksFriends,
  parseOwnTracks,
} from "./model";

const now = new Date("2026-12-19T15:00:00Z");
const tst = Math.floor(now.getTime() / 1000);

describe("platsnyckeln", () => {
  it("har rätt form och bara hashen kan sparas", () => {
    const t = generateLocationToken();
    expect(t.token).toMatch(/^blp_[A-Za-z0-9_-]{43}$/);
    expect(t.hash).toBe(hashLocationToken(t.token));
    expect(t.prefix).toBe(t.token.slice(0, 10));
  });

  it("läses ur Basic (lösenordet) och Bearer, aldrig något annat", () => {
    const { token } = generateLocationToken();
    const b64 = (s: string) => Buffer.from(s).toString("base64");
    expect(locationTokenFromHeader(`Basic ${b64(`binderlab:${token}`)}`)).toBe(token);
    expect(locationTokenFromHeader(`Basic ${b64(`a:b:${token}`)}`)).toBeNull();
    expect(locationTokenFromHeader(`Bearer ${token}`)).toBe(token);
    expect(locationTokenFromHeader(`Basic ${b64(token)}`)).toBeNull();
    expect(locationTokenFromHeader(`Basic ${b64("binderlab:blw_x")}`)).toBeNull();
    expect(locationTokenFromHeader(null)).toBeNull();
    expect(locationTokenFromHeader(`Basic ${"A".repeat(400)}`)).toBeNull();
  });
});

describe("det OwnTracks skickar", () => {
  it("en plats med noggrannhet och batteri", () => {
    expect(
      parseOwnTracks({ _type: "location", lat: 57.7, lon: 11.9, tst, acc: 12.4, batt: 81 }, now),
    ).toEqual({
      latitude: 57.7,
      longitude: 11.9,
      accuracyM: 12,
      batteryPct: 81,
      recordedAt: now,
    });
  });

  it("inget annat än giltiga platser", () => {
    for (const b of [
      null,
      [],
      "x",
      { _type: "transition", lat: 1, lon: 1, tst },
      { _type: "location", lat: 91, lon: 1, tst },
      { _type: "location", lat: 1, lon: "1", tst },
      { _type: "location", lat: 1, lon: 1, tst: tst + 3600 },
      { _type: "location", lat: 1, lon: 1, tst: tst - 8 * 86400 },
    ]) {
      expect(parseOwnTracks(b, now)).toBeNull();
    }
    expect(
      parseOwnTracks({ _type: "location", lat: 1, lon: 1, tst, acc: -1, batt: 300 }, now),
    ).toMatchObject({ accuracyM: null, batteryPct: null });
  });
});

describe("svaret och inställningslänken", () => {
  it("initialer", () => {
    expect(initials("William Björkman")).toBe("WB");
    expect(initials("mike")).toBe("MI");
    expect(initials("  ")).toBe("??");
    expect(initials("åsa-lena")).toBe("ÅL");
  });

  it("de andra som kort och plats", () => {
    expect(
      ownTracksFriends([
        {
          userId: "u1",
          name: "Mike",
          latitude: 57.7,
          longitude: 11.9,
          accuracyM: null,
          batteryPct: 50,
          recordedAt: now.toISOString(),
        },
      ]),
    ).toEqual([
      { _type: "card", tid: "MI", name: "Mike", topic: "owntracks/binderlab/u1" },
      {
        _type: "location",
        tid: "MI",
        topic: "owntracks/binderlab/u1",
        lat: 57.7,
        lon: 11.9,
        tst,
        batt: 50,
      },
    ]);
  });

  it("länken ställer in HTTP-läget mot vår adress med nyckeln", () => {
    const { token } = generateLocationToken();
    const link = ownTracksConfigLink("https://app.test/", token, "William Björkman");
    expect(link.startsWith("owntracks:///config?inline=")).toBe(true);
    const json = JSON.parse(
      Buffer.from(decodeURIComponent(link.split("inline=")[1]!), "base64").toString("utf8"),
    ) as Record<string, unknown>;
    expect(json).toMatchObject({
      _type: "configuration",
      mode: 3,
      url: "https://app.test/api/plats/v1/owntracks",
      auth: true,
      password: token,
      tid: "WB",
      monitoring: 2,
    });
    expect(() => ownTracksConfigLink("http://evil.test", token, "x")).toThrow();
    expect(() => ownTracksConfigLink("https://app.test", "blp_x", "x")).toThrow();
  });
});
