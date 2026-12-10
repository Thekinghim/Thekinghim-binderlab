/** Vakten som laddar om ett stannat periodbyte gäller bara Hem (alla kort har periodnyckel). */
import { describe, expect, it } from "vitest";

import { stallReloads } from "./shell-navigation";

describe("stallReloads", () => {
  it("Hem med period laddas om när svaret har stannat", () => {
    expect(stallReloads("/?period=idag")).toBe(true);
    expect(stallReloads("/")).toBe(true);
  });

  it("andra sidor laddas aldrig om av vakten", () => {
    expect(stallReloads("/forsaljning?period=30d")).toBe(false);
    expect(stallReloads("/bokforing?fran=2026-01-01")).toBe(false);
    expect(stallReloads("/pengar?period=7d")).toBe(false);
  });
});
