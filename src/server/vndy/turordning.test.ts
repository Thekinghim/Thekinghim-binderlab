import { describe, expect, it } from "vitest";

import { vndyMachinesOldestFirst } from "./turordning";

const cfg = (machines: Record<string, unknown>) => ({ vndy: { machines } });
const ids = (ms: { id: string }[]) => ms.map((m) => m.id);

describe("vndyMachinesOldestFirst", () => {
  const ms = [{ id: "a" }, { id: "b" }, { id: "c" }];

  it("läser den automat som lästes längst sedan först", () => {
    const c = cfg({
      a: { txReadAt: "2026-01-01T16:50:00Z" },
      b: { txReadAt: "2026-01-01T12:20:00Z" },
      c: { txReadAt: "2026-01-01T14:00:00Z" },
    });
    expect(ids(vndyMachinesOldestFirst(ms, c))).toEqual(["b", "c", "a"]);
  });

  it("aldrig lästa automater först, annars ordningen från Vndy", () => {
    const c = cfg({ a: { txReadAt: "2026-01-01T10:00:00Z" }, b: {}, c: { txReadAt: "trasigt" } });
    expect(ids(vndyMachinesOldestFirst(ms, c))).toEqual(["b", "c", "a"]);
    expect(ids(vndyMachinesOldestFirst(ms, null))).toEqual(["a", "b", "c"]);
  });
});
