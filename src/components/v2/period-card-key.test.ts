import { describe, expect, it } from "vitest";

import { periodCardKey } from "./period-card-key";

const igar = { key: "igar", period: { start: "2026-12-09", end: "2026-12-09" } };
const idag = { key: "idag", period: { start: "2026-12-10", end: "2026-12-10" } };

describe("periodCardKey", () => {
  it("ett periodbyte (I går → I dag) ger en ny nyckel: korten får nya gränser och laddas direkt", () => {
    expect(periodCardKey(igar, { period: "igar" })).not.toBe(
      periodCardKey(idag, { period: "idag" }),
    );
  });

  it("samma period och filter i annan ordning i adressen ger samma nyckel", () => {
    expect(periodCardKey(igar, { period: "igar", butik: ["b", "a"], vmb: "1" })).toBe(
      periodCardKey(igar, { vmb: "1", butik: ["a", "b"], period: "igar" }),
    );
  });

  it("ett nytt filter ger en ny nyckel; tomma parametrar räknas inte", () => {
    expect(periodCardKey(igar, { period: "igar" })).not.toBe(
      periodCardKey(igar, { period: "igar", butik: "a" }),
    );
    expect(periodCardKey(igar, { period: "igar", butik: undefined })).toBe(
      periodCardKey(igar, { period: "igar" }),
    );
  });

  it("samma namn men annan tolkad period (t.ex. över ett dygnsskifte) ger en ny nyckel", () => {
    expect(periodCardKey(idag, {})).not.toBe(
      periodCardKey({ key: "idag", period: { start: "2026-12-11", end: "2026-12-11" } }, {}),
    );
  });
});
