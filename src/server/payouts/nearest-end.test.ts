import { describe, expect, it } from "vitest";

import { nearestEnd } from "./nearest-end";

const run = async (amounts: number[], target: number) => {
  let reads = 0;
  const days = amounts.map((_, i) => String(i));
  const r = await nearestEnd(
    days,
    target,
    async (d) => {
      reads++;
      return amounts[Number(d)]!;
    },
    (v) => v,
  );
  return { best: r?.best ?? null, reads };
};

describe("nearestEnd", () => {
  it("väljer den närmaste dagen, över eller under", async () => {
    expect((await run([10, 20, 40, 70], 42)).best).toBe(2);
    expect((await run([10, 20, 40, 70], 60)).best).toBe(3);
  });
  it("lika långt ifrån: den tidigare dagen, även när summan står still", async () => {
    expect((await run([10, 30], 20)).best).toBe(0);
    expect((await run([10, 20, 20, 20, 50], 20)).best).toBe(1);
  });
  it("dagar utan köp sist: den sista dagen med köp", async () => {
    expect((await run([10, 20, 20, 20, 20, 20], 500)).best).toBe(1);
    expect((await run([10, 20, 20, 20, 20, 90], 30)).best).toBe(1);
  });
  it("målet nås inte: sista dagen. Målet är redan passerat: första", async () => {
    expect((await run([10, 20, 30], 500)).best).toBe(2);
    expect((await run([10, 20, 30], 1)).best).toBe(0);
  });
  it("en dag som sänker summan", async () => {
    expect((await run([10, 50, 48, 90], 49)).best).toBe(1);
    expect((await run([10, 52, 49, 90], 49)).best).toBe(2);
  });
  it("dagar som sänker summan efteråt (hyra, återbetalning): den bästa dagen hittas", async () => {
    const rent = [100, 200, 300, 295, 290, 285, 280, 275, 270, 265];
    expect((await run(rent, 300)).best).toBe(2);
    expect((await run([100, 300, 360, 260, 300, 350], 350)).best).toBe(5);
  });
  it("få uträkningar för 92 dagar, och tomt utan dagar", async () => {
    const r = await run(
      Array.from({ length: 92 }, (_, i) => i * 10),
      433,
    );
    expect(r.best).toBe(43);
    expect(r.reads).toBeLessThanOrEqual(11);
    expect((await run([], 1)).best).toBeNull();
  });
});
