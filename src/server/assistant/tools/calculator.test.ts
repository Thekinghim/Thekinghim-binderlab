import { describe, expect, it } from "vitest";

import { evaluateExpression } from "./calculator";

describe("evaluateExpression", () => {
  it.each([
    ["1 + 2 * 3", 7],
    ["(4 280 − 3 610) / 3 610 * 100", ((4280 - 3610) / 3610) * 100],
    ["4 280,50 + 0,5", 4281],
    ["200 × 25 %", 50],
    ["-3 + 5", 2],
    ["1 234 567 ÷ 1000", 1234.567],
    ["(2+3)*(4-1)", 15],
  ])("%s", (expr, expected) => {
    expect(evaluateExpression(expr)).toBeCloseTo(expected, 10);
  });

  it.each(["1 / 0", "2 +", "(1 + 2", "abc", "1,2,3", ""])("nekar %s", (expr) => {
    expect(() => evaluateExpression(expr)).toThrow();
  });
});
