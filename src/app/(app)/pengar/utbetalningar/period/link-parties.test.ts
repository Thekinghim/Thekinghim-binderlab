import { describe, expect, it } from "vitest";

import { withLinkParties } from "./text";

const LINK = { from: "Partner AB (org.nr 000000-0000)", to: "Vi AB (org.nr 000000-0001)" };

describe("bolagen ur länken", () => {
  it("fyller i när inget är sparat, även över förslaget ur inställningarna", () => {
    const own = { from: "", to: "Vi AB (org.nr 000000-0009)", saved: false };
    expect(withLinkParties(own, LINK)).toEqual({ ...LINK, saved: false });
    expect(withLinkParties(own, { from: "", to: "" })).toEqual(own);
  });
  it("ersätter ett sparat bolag utan org.nr, och sparas då igen", () => {
    const own = { from: "Partner", to: "Vi AB (org.nr 000000-0009)", saved: true };
    expect(withLinkParties(own, LINK)).toEqual({ from: LINK.from, to: own.to, saved: false });
  });
  it("rör inte sparade bolag med org.nr", () => {
    const own = { from: "P (org.nr 000000-0008)", to: "V (0000000009)", saved: true };
    expect(withLinkParties(own, LINK)).toEqual(own);
  });
});
