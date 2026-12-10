/**
 * Kortens felskydd (SafeSuspense) släpper Nexts styrfel vidare: en omdirigering eller 404 i
 * ett kort ska inte bli "Kortet kunde inte laddas".
 */
import { describe, expect, it } from "vitest";

import { isNavigationError } from "./safe-suspense";

describe("isNavigationError", () => {
  it("känner igen redirect() och notFound()/forbidden()", () => {
    expect(isNavigationError({ digest: "NEXT_REDIRECT;replace;/logga-in;307;" })).toBe(true);
    expect(isNavigationError({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" })).toBe(true);
    expect(isNavigationError({ digest: "NEXT_HTTP_ERROR_FALLBACK;403" })).toBe(true);
  });

  it("vanliga fel och nätfel är kortfel", () => {
    expect(isNavigationError(new TypeError("Load failed"))).toBe(false);
    expect(isNavigationError({ digest: "1234567890" })).toBe(false);
    expect(isNavigationError(null)).toBe(false);
    expect(isNavigationError("NEXT_REDIRECT")).toBe(false);
  });
});
