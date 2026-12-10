import { describe, expect, it } from "vitest";

import { VIEW_STATE_MAX_AGE_SECONDS, viewStateTooOld } from "./view-state-age";

describe("viewStateTooOld", () => {
  const now = Date.UTC(2026, 11, 10, 12, 0, 0);

  it("ett läge som nyss sparats visas (läses om i bakgrunden efter en minut)", () => {
    expect(viewStateTooOld(now - 61_000, now)).toBe(false);
    expect(viewStateTooOld(now - VIEW_STATE_MAX_AGE_SECONDS * 1000, now)).toBe(false);
  });

  it("ett läge äldre än gränsen läses om innan sidan visas", () => {
    expect(viewStateTooOld(now - VIEW_STATE_MAX_AGE_SECONDS * 1000 - 1, now)).toBe(true);
  });

  it("utan tid (äldre version) räknas läget som för gammalt", () => {
    expect(viewStateTooOld(undefined, now)).toBe(true);
    expect(viewStateTooOld(Number.NaN, now)).toBe(true);
  });
});
