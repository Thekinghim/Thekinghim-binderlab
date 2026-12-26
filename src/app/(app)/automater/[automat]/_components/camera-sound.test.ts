import { expect, it } from "vitest";

import { nextStart } from "./camera-sound";

it("ljudet får en liten buffert, följer i ordning och hoppar ikapp när det släpar", () => {
  expect(nextStart(10, 0)).toBe(10.25);
  expect(nextStart(10, 10.4)).toBe(10.4);
  expect(nextStart(10, 11.5)).toBeNull();
});
