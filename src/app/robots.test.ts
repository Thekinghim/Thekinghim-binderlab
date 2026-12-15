import { describe, expect, it } from "vitest";

import robots from "./robots";

describe("robots.txt", () => {
  it("stänger hela webbplatsen för alla sökrobotar", () => {
    expect(robots()).toEqual({ rules: { userAgent: "*", disallow: "/" } });
  });
});
