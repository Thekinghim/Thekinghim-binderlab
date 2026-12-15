/**
 * Efter att Vercel frusit funktionen medan poolen öppnade anslutningar avvisar postgres.js
 * nästa förfrågans frågor direkt med CONNECT_TIMEOUT (Fel-id 82476278: hela skalet föll).
 * Ett anslutningsfel innan transaktionen börjat försöks en gång till på en ny pool, och en
 * frysning upptäcks så att poolen byts ut innan nästa förfrågan når den.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { isConnectionError, maxPipelineFor, startThawWatch, withConnectionRetry } =
  await import("./client");

const connectTimeout = () =>
  Object.assign(new Error("write CONNECT_TIMEOUT 127.0.0.1:5432"), { code: "CONNECT_TIMEOUT" });

/** En falsk pool: `begin` kastar CONNECT_TIMEOUT så länge poolen är "trasig". */
function fakePools() {
  const ended: string[] = [];
  let n = 0;
  let current = "pool-0";
  const broken = new Set(["pool-0"]);
  return {
    ended,
    deps: {
      get: () => current,
      drop: (db: string) => {
        if (db !== current) return;
        ended.push(db);
        n += 1;
        current = `pool-${n}`;
      },
    },
    begin: async (db: string, enter: () => void, body: () => Promise<string>) => {
      if (broken.has(db)) throw connectTimeout();
      enter();
      return body();
    },
    breakAll: () => {
      for (let i = 0; i < 5; i += 1) broken.add(`pool-${i}`);
    },
  };
}

describe("isConnectionError", () => {
  it("känner igen postgres.js-koder, också inslagna i Drizzles fel (cause)", () => {
    expect(isConnectionError(connectTimeout())).toBe(true);
    expect(isConnectionError(new Error("Failed query: begin", { cause: connectTimeout() }))).toBe(
      true,
    );
    expect(isConnectionError(Object.assign(new Error("x"), { code: "CONNECTION_ENDED" }))).toBe(
      true,
    );
  });

  it("vanliga fel (syntax, RLS, statement timeout) är inga anslutningsfel", () => {
    expect(isConnectionError(Object.assign(new Error("syntax"), { code: "42601" }))).toBe(false);
    expect(isConnectionError(Object.assign(new Error("timeout"), { code: "57014" }))).toBe(false);
    expect(isConnectionError(new Error("plain"))).toBe(false);
    expect(isConnectionError(null)).toBe(false);
  });
});

describe("withConnectionRetry", () => {
  it("CONNECT_TIMEOUT innan transaktionen börjat: ny pool, den gamla stängs, svaret kommer", async () => {
    const f = fakePools();
    const body = vi.fn(async () => "data");
    const result = await withConnectionRetry(f.deps, (db, enter) => f.begin(db, enter, body));
    expect(result).toBe("data");
    expect(f.ended).toEqual(["pool-0"]);
    expect(body).toHaveBeenCalledTimes(1);
  });

  it("försöker bara en gång till", async () => {
    const f = fakePools();
    f.breakAll();
    const run = vi.fn((db: string, enter: () => void) => f.begin(db, enter, async () => "x"));
    await expect(withConnectionRetry(f.deps, run)).rejects.toThrow("CONNECT_TIMEOUT");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("ett anslutningsfel efter att transaktionen börjat försöks inte igen", async () => {
    const f = fakePools();
    const deps = { get: () => "ok", drop: vi.fn() };
    const run = vi.fn(async (_db: string, enter: () => void) => {
      enter();
      throw connectTimeout();
    });
    await expect(withConnectionRetry(deps, run)).rejects.toThrow("CONNECT_TIMEOUT");
    expect(run).toHaveBeenCalledTimes(1);
    expect(deps.drop).not.toHaveBeenCalled();
    expect(f.ended).toEqual([]);
  });

  it("andra fel innan transaktionen försöks inte igen", async () => {
    const deps = { get: () => "ok", drop: vi.fn() };
    const run = vi.fn(async () => {
      throw new Error("annat");
    });
    await expect(withConnectionRetry(deps, run)).rejects.toThrow("annat");
    expect(run).toHaveBeenCalledTimes(1);
    expect(deps.drop).not.toHaveBeenCalled();
  });
});

describe("startThawWatch", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("en lucka längre än gränsen (funktionen var fryst) släpper poolen, vanliga tick gör det inte", () => {
    vi.useFakeTimers();
    let clock = 0;
    const onThaw = vi.fn();
    const stop = startThawWatch({ onThaw, now: () => clock, tickMs: 1_000, gapMs: 5_000 });
    for (let i = 0; i < 3; i += 1) {
      clock += 1_000;
      vi.advanceTimersByTime(1_000);
    }
    expect(onThaw).not.toHaveBeenCalled();
    // Fryst i 60 s: nästa tick kommer med en lång lucka.
    clock += 60_000;
    vi.advanceTimersByTime(1_000);
    expect(onThaw).toHaveBeenCalledTimes(1);
    clock += 1_000;
    vi.advanceTimersByTime(1_000);
    expect(onThaw).toHaveBeenCalledTimes(1);
    stop();
  });
});

describe("maxPipelineFor", () => {
  it("mot poolern i transaktionsläge: en fråga åt gången per anslutning", () => {
    expect(maxPipelineFor("postgresql://u:p@pooler.example.com:6543/postgres")).toBe(1);
    expect(maxPipelineFor("postgresql://u:p@db.example.com:5432/postgres?pgbouncer=true")).toBe(1);
  });

  it("mot en direkt anslutning: postgres.js standardvärde", () => {
    expect(maxPipelineFor("postgresql://u:p@localhost:54322/postgres")).toBeUndefined();
    expect(maxPipelineFor("inte en url")).toBeUndefined();
  });
});
