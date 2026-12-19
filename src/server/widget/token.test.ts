import { describe, expect, it } from "vitest";

import {
  bearerWidgetToken,
  generateWidgetToken,
  hashWidgetToken,
  isWidgetToken,
  sameWidgetHash,
} from "./token";

describe("widgetnycklar", () => {
  it("en ny nyckel: rätt format, sha256 och prefix, aldrig två lika", () => {
    const a = generateWidgetToken();
    const b = generateWidgetToken();
    expect(isWidgetToken(a.token)).toBe(true);
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(a.hash).toBe(hashWidgetToken(a.token));
    expect(a.prefix).toBe(a.token.slice(0, 10));
    expect(a.token).not.toBe(b.token);
    expect(a.hash).not.toBe(b.hash);
  });

  it("bara Bearer i huvudet, med en nyckel i rätt format", () => {
    const { token } = generateWidgetToken();
    expect(bearerWidgetToken(`Bearer ${token}`)).toBe(token);
    expect(bearerWidgetToken(`Bearer  ${token} `)).toBe(token);
    for (const bad of [
      null,
      "",
      token,
      `bearer ${token}`,
      `Basic ${token}`,
      `Bearer ${token}x`,
      `Bearer ${token.slice(0, -1)}`,
      `Bearer blsync_${"a".repeat(43)}`,
      `Bearer ${token} extra`,
      `Bearer ${"a".repeat(300)}`,
    ]) {
      expect(bearerWidgetToken(bad)).toBeNull();
    }
  });

  it("jämför hashar", () => {
    const h = hashWidgetToken("blw_x");
    expect(sameWidgetHash(h, h)).toBe(true);
    expect(sameWidgetHash(h, hashWidgetToken("blw_y"))).toBe(false);
    expect(sameWidgetHash(h, "kort")).toBe(false);
  });
});
