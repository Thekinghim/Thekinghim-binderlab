import { describe, expect, it } from "vitest";

import {
  blend,
  findProblem,
  GRID_H,
  GRID_W,
  inWindow,
  lastStay,
  nextCheck,
  nextPoll,
  nextStreak,
  shelfText,
  START_AREAS,
  type Area,
  type Grid,
} from "./smart-model";

const TZ = "Europe/Stockholm";
const inside = (a: Area, x: number, y: number) =>
  x >= a.x * GRID_W && x < (a.x + a.w) * GRID_W && y >= a.y * GRID_H && y < (a.y + a.h) * GRID_H;

/** Ett rum med en automat: rutigt rum, hyllor i glaset och en lysande skärm. */
function room(
  o: { screen?: number; glass?: number; light?: number; dx?: number; noise?: number } = {},
): Grid {
  const g = new Uint8Array(GRID_W * GRID_H);
  for (let y = 0; y < GRID_H; y++) {
    for (let px = 0; px < GRID_W; px++) {
      const x = px + (o.dx ?? 0);
      let v =
        (60 + 90 * Math.abs(Math.sin(x / 5.3)) * Math.abs(Math.cos(y / 7.1))) * (o.light ?? 1);
      if (inside(START_AREAS.glass, x, y))
        v = (y % 6 < 2 ? 90 : 190 + ((x * 7) % 30)) * (o.glass ?? 1);
      if (inside(START_AREAS.screen, x, y))
        v = (o.screen ?? 170) + ((x + y) % 5) * 6 * (o.screen === 6 ? 0 : 1);
      g[y * GRID_W + px] = Math.min(
        255,
        Math.max(0, v + (o.noise ? (px * 13 + y * 7) % o.noise : 0)),
      );
    }
  }
  return g;
}
const base = room();

describe("kameravakten", () => {
  it("allt ser ut som det ska, också med annat ljus, brus och en annan film på skärmen", () => {
    for (const now of [
      base,
      room({ light: 0.6 }),
      room({ light: 1.4, noise: 12 }),
      room({ screen: 110 }),
    ]) {
      expect(findProblem(base, now, START_AREAS)).toBeNull();
    }
  });
  it("skärmen är svart, automaten är släckt, eller kameran ser inget", () => {
    expect(findProblem(base, room({ screen: 6 }), START_AREAS)).toBe("skarm");
    expect(findProblem(base, room({ screen: 6, glass: 0.1 }), START_AREAS)).toBe("slackt");
    expect(findProblem(base, new Uint8Array(GRID_W * GRID_H).fill(3), START_AREAS)).toBe("mork");
  });
  it("kameran har vridits", () => {
    expect(findProblem(base, room({ dx: 9 }), START_AREAS)).toBe("vriden");
  });
  it("någon står framför glaset", () => {
    const now = base.slice();
    for (let y = 6; y < GRID_H; y++)
      for (let x = 24; x < 42; x++) now[y * GRID_W + x] = 50 + ((x * y) % 9);
    expect(findProblem(base, now, START_AREAS)).toBe("skymd");
  });
  it("det normala följer långsamt med", () => {
    expect(blend(Uint8Array.of(100), Uint8Array.of(200))[0]).toBe(115);
  });
});

it("räknar bara samma problem i rad, med minst fem minuter emellan", () => {
  const t = (m: number) => new Date(Date.UTC(2026, 11, 26, 12, m));
  const one = { problem: "skymd" as const, ...nextStreak({}, "skymd", t(0)) };
  expect(one.streak).toBe(1);
  expect(nextStreak(one, "skymd", t(2)).streak).toBe(1);
  expect(nextStreak(one, "skymd", t(10)).streak).toBe(2);
  expect(nextStreak(one, "skarm", t(10)).streak).toBe(1);
  expect(nextStreak(one, null, t(10)).streak).toBe(0);
});

describe("tiderna", () => {
  const at = (iso: string) => new Date(iso);
  it("nästa kontroll är på dagen i svensk tid", () => {
    expect(nextCheck(at("2026-12-26T14:20:00Z"), TZ).toISOString()).toBe(
      "2026-12-26T17:00:00.000Z",
    );
    expect(nextCheck(at("2026-12-26T17:00:30Z"), TZ).toISOString()).toBe(
      "2026-12-27T08:00:00.000Z",
    );
    expect(nextCheck(at("2026-07-01T17:00:00Z"), TZ).toISOString()).toBe(
      "2026-07-02T07:00:00.000Z",
    );
  });
  it("fönstret går över midnatt, och samma tid betyder dygnet runt", () => {
    expect(inWindow(at("2026-12-26T21:00:00Z"), "22:00", "07:00", TZ)).toBe(true);
    expect(inWindow(at("2026-12-26T05:59:00Z"), "22:00", "07:00", TZ)).toBe(true);
    expect(inWindow(at("2026-12-26T06:00:00Z"), "22:00", "07:00", TZ)).toBe(false);
    expect(inWindow(at("2026-12-26T12:00:00Z"), "08:00", "08:00", TZ)).toBe(true);
    expect(inWindow(at("2026-12-26T12:00:00Z"), "09:00", "17:00", TZ)).toBe(true);
  });
  it("händelserna hämtas var femte minut i fönstret, annars när det börjar", () => {
    const night = at("2026-12-26T23:00:00Z");
    expect(nextPoll(night, "22:00", "07:00", TZ).getTime() - night.getTime()).toBe(270_000);
    expect(nextPoll(at("2026-12-26T12:00:00Z"), "22:00", "07:00", TZ).toISOString()).toBe(
      "2026-12-26T21:00:00.000Z",
    );
  });
});

it("bara den som står kvar räknas, inte den som går förbi", () => {
  const t = (...s: number[]) => s.map((x) => new Date(1_800_000_000_000 + x * 1000));
  expect(lastStay([])).toBeNull();
  expect(lastStay(t(0))).toBeNull();
  // Två olika som går förbi med fem minuters mellanrum, och samma händelse två gånger tätt.
  expect(lastStay(t(0, 300, 600))).toBeNull();
  expect(lastStay(t(0, 5))).toBeNull();
  // Händelserna kommer i vilken ordning som helst. Det senaste besöket gäller.
  const [a, b] = t(1000, 1090);
  expect(lastStay(t(1090, 0, 1000, 40))).toEqual({ from: a, to: b });
});

it("texten om tomma fack säger vilka och vad som borde finnas", () => {
  const lane = (slotNo: number) => ({ slotNo, name: "Vara", quantity: 4 });
  expect(shelfText([lane(17)])).toEqual({
    title: "Fack 17 ser tomt ut",
    detail:
      "Fack 17: Vara, 4 st enligt Binderlab. Kontrollera om något har fastnat eller om antalet är fel.",
  });
  expect(shelfText([lane(3), lane(17)]).title).toBe("2 fack ser tomma ut: 3, 17");
});
