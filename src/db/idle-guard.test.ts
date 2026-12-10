/**
 * Sidornas skydd mot döda anslutningar (withRls): kontroll efter en tystnad (funktionen har
 * legat fryst) och en gräns för hur länge en transaktion får vänta på att komma igång. Förut
 * hängde ett periodbyte på Hem då tills man själv gick till en annan sida och tillbaka.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { createIdleGuard, startWithin } = await import("./client");

describe("createIdleGuard", () => {
  it("kontrollerar inget första gången eller strax efter förra frågan", async () => {
    let now = 1_000;
    const check = vi.fn(async () => {});
    const g = createIdleGuard({ now: () => now, idleMs: 10_000, check });
    await g.ready();
    g.begin();
    g.end();
    now += 9_000;
    await g.ready();
    expect(check).not.toHaveBeenCalled();
  });

  it("efter en tystnad kontrolleras anslutningen en gång, också vid samtidiga anrop", async () => {
    let now = 0;
    let release!: () => void;
    const check = vi.fn(() => new Promise<void>((r) => (release = r)));
    const g = createIdleGuard({ now: () => now, idleMs: 10_000, check });
    g.begin();
    g.end();
    now = 60_000;
    const a = g.ready();
    const b = g.ready();
    expect(check).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([a, b]);
    // Kontrollen räknas som aktivitet: nästa anrop direkt efter kontrolleras inte igen.
    await g.ready();
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("en databas som inte svarar ger ett fel (ingen väntan utan slut), och nästa försök kontrollerar igen", async () => {
    let now = 0;
    const check = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("Databasen svarar inte."))
      .mockResolvedValueOnce(undefined);
    const g = createIdleGuard({ now: () => now, idleMs: 10_000, check });
    g.begin();
    g.end();
    now = 30_000;
    await expect(g.ready()).rejects.toThrow("svarar inte");
    await g.ready();
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("en transaktion som hängt sig sedan länge hindrar inte kontrollen (fryst instans)", async () => {
    let now = 0;
    const check = vi.fn(async () => {});
    const g = createIdleGuard({ now: () => now, idleMs: 10_000, check });
    g.begin(); // blir aldrig klar (död anslutning)
    now = 120_000;
    await g.ready();
    expect(check).toHaveBeenCalledTimes(1);
  });
});

describe("startWithin", () => {
  it("en transaktion som inte kommer igång avbryts med ett fel och anslutningarna släpps", async () => {
    vi.useFakeTimers();
    try {
      const onStall = vi.fn();
      const p = startWithin(new Promise<never>(() => {}), () => false, 15_000, onStall);
      const result = expect(p).rejects.toThrow("Databasen svarar inte");
      await vi.advanceTimersByTimeAsync(15_000);
      await result;
      expect(onStall).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("en transaktion som har kommit igång får ta den tid den behöver", async () => {
    vi.useFakeTimers();
    try {
      const onStall = vi.fn();
      let finish!: (v: string) => void;
      const p = startWithin(new Promise<string>((r) => (finish = r)), () => true, 15_000, onStall);
      await vi.advanceTimersByTimeAsync(60_000);
      finish("klar");
      await expect(p).resolves.toBe("klar");
      expect(onStall).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ett fel i transaktionen kommer fram som det är", async () => {
    const p = startWithin(
      Promise.reject(new Error("RLS nekade")),
      () => true,
      15_000,
      () => {},
    );
    await expect(p).rejects.toThrow("RLS nekade");
  });
});
