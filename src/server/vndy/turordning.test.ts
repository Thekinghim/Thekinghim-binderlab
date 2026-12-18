import { describe, expect, it } from "vitest";

import { vndyCaughtUpAt, vndyMachinesOldestFirst } from "./turordning";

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

describe("vndyMachinesOldestFirst: fel och simulerade automater", () => {
  it("en automat som försökte läsas (och fallerade) hamnar sist", () => {
    const c = cfg({
      a: { txReadAt: "2026-01-01T10:00:00Z", txTriedAt: "2026-01-01T17:00:00Z" },
      b: { txReadAt: "2026-01-01T16:00:00Z" },
    });
    expect(ids(vndyMachinesOldestFirst([{ id: "a" }, { id: "b" }], c))).toEqual(["b", "a"]);
  });

  it("en simulerad automat läses sist, även aldrig läst", () => {
    const c = cfg({ b: { txReadAt: "2026-01-01T16:00:00Z" } });
    const list = [{ id: "sim", isSimulated: true }, { id: "b" }];
    expect(ids(vndyMachinesOldestFirst(list, c))).toEqual(["b", "sim"]);
  });
});

describe("vndyCaughtUpAt", () => {
  it("den äldsta tiden då köpen lästes klart", () => {
    const c = cfg({
      a: { txOkAt: "2026-01-01T16:50:00.000Z", txReadAt: "2026-01-01T16:50:00.000Z" },
      b: { txOkAt: "2026-01-01T16:45:00.000Z" },
    });
    expect(vndyCaughtUpAt(c, ["a", "b"])).toBe("2026-01-01T16:45:00.000Z");
    expect(vndyCaughtUpAt(c, ["a"])).toBe("2026-01-01T16:50:00.000Z");
  });

  it("null när någon automat inte är klart läst, eller ingen automat", () => {
    const c = cfg({
      a: { txOkAt: "2026-01-01T16:50:00Z" },
      b: { txReadAt: "2026-01-01T16:55:00Z" },
    });
    expect(vndyCaughtUpAt(c, ["a", "b"])).toBeNull();
    expect(vndyCaughtUpAt(c, ["a", "x"])).toBeNull();
    expect(vndyCaughtUpAt(c, [])).toBeNull();
    expect(vndyCaughtUpAt(null, ["a"])).toBeNull();
  });
});
