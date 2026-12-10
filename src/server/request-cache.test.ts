/**
 * cache(): React cache utanför en förfrågan (här: inget minne, som utanför en rendering),
 * och ett eget minne per förfrågan i route handlers (runInRequestScope).
 */

import { describe, expect, it, vi } from "vitest";

// Som React cache utanför en rendering: minns ingenting.
vi.mock("react", () => ({ cache: <F>(fn: F) => fn }));

import { cache, inRequestScope, runInRequestScope } from "./request-cache";

describe("cache", () => {
  it("utanför ett förfrågningsminne: React cache (här utan minne)", () => {
    const fn = vi.fn(() => ({}));
    const c = cache(fn);
    c();
    c();
    expect(fn).toHaveBeenCalledTimes(2);
    expect(inRequestScope()).toBe(false);
  });

  it("i en förfrågan: en gång per funktion och argument, även efter await", async () => {
    const fn = vi.fn(async (n: number) => ({ n }));
    const other = vi.fn(async (n: number) => ({ n }));
    const c = cache(fn);
    const d = cache(other);
    await runInRequestScope(async () => {
      expect(inRequestScope()).toBe(true);
      const a = await c(1);
      await Promise.resolve();
      expect(await c(1)).toBe(a);
      expect(await c(2)).not.toBe(a);
      await d(1);
    });
    expect(fn).toHaveBeenCalledTimes(2);
    expect(other).toHaveBeenCalledTimes(1);
  });

  it("inget delas mellan förfrågningar", async () => {
    const fn = vi.fn(async () => ({}));
    const c = cache(fn);
    const a = await runInRequestScope(() => c());
    const b = await runInRequestScope(() => c());
    expect(a).not.toBe(b);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("objekt jämförs på identiteten, inte innehållet", () => {
    const fn = vi.fn((o: { k: number }) => o.k);
    const c = cache(fn);
    runInRequestScope(() => {
      const o = { k: 1 };
      c(o);
      c(o);
      c({ k: 1 });
    });
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("strängen '1' och talet 1 är olika argument", () => {
    const fn = vi.fn((v: unknown) => v);
    const c = cache(fn);
    runInRequestScope(() => {
      c("1");
      c(1);
    });
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("ett avvisat löfte minns också (läses inte om i samma förfrågan)", async () => {
    const fn = vi.fn(async () => {
      throw new Error("fel");
    });
    const c = cache(fn);
    await runInRequestScope(async () => {
      await expect(c()).rejects.toThrow("fel");
      await expect(c()).rejects.toThrow("fel");
    });
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
