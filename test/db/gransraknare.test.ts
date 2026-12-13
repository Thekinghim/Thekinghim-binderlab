/**
 * Gränsräknaren i databasen (private.rate_limit_consume): delas mellan "instanser",
 * räknar alla nycklar i ett steg, håller vid samtidiga anrop, börjar om när fönstret
 * gått ut och kan inte läsas eller ändras av inloggade användare.
 */

import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { getServiceDb } from "../../src/db/client";
import { createSharedRateLimiter, purgeRateLimits } from "../../src/server/rate-limit-db";

function unique(): string {
  return randomUUID().slice(0, 8);
}

describe("gränsräknaren i databasen", () => {
  it("två limiters (två serverinstanser) delar samma räknare", async () => {
    const id = unique();
    const a = createSharedRateLimiter({ name: "test", limit: 3, windowMs: 60_000 });
    const b = createSharedRateLimiter({ name: "test", limit: 3, windowMs: 60_000 });
    expect((await a.consume([{ key: id }])).allowed).toBe(true);
    expect((await b.consume([{ key: id }])).allowed).toBe(true);
    expect((await a.consume([{ key: id }])).allowed).toBe(true);
    const denied = await b.consume([{ key: id }]);
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterMs).toBeGreaterThan(50_000);
    expect(denied.retryAfterMs).toBeLessThanOrEqual(60_000);
  });

  it("namnet skiljer räknarna åt", async () => {
    const id = unique();
    const a = createSharedRateLimiter({ name: "test-a", limit: 1, windowMs: 60_000 });
    const b = createSharedRateLimiter({ name: "test-b", limit: 1, windowMs: 60_000 });
    expect((await a.consume([{ key: id }])).allowed).toBe(true);
    expect((await b.consume([{ key: id }])).allowed).toBe(true);
    expect((await a.consume([{ key: id }])).allowed).toBe(false);
  });

  it("en spärrad nyckel räknar inte upp de andra", async () => {
    const id = unique();
    const l = createSharedRateLimiter({ name: "test", limit: 5, windowMs: 60_000 });
    expect((await l.consume([{ key: `${id}:konto`, limit: 1 }])).allowed).toBe(true);
    // Kontot är spärrat: paret räknas inte.
    for (let i = 0; i < 3; i++) {
      expect(
        (await l.consume([{ key: `${id}:par` }, { key: `${id}:konto`, limit: 1 }])).allowed,
      ).toBe(false);
    }
    const rows = await getServiceDb().execute(
      sql`select count from private.rate_limit_buckets where key = ${`test:${id}:par`}`,
    );
    expect(Number((Array.from(rows)[0] as { count: number }).count)).toBe(0);
  });

  it("kostnaden räknas (t.ex. antal mejl) och ett för stort anrop nekas helt", async () => {
    const id = unique();
    const l = createSharedRateLimiter({ name: "test", limit: 10, windowMs: 60_000 });
    expect((await l.consume([{ key: id, cost: 7 }])).allowed).toBe(true);
    expect((await l.consume([{ key: id, cost: 4 }])).allowed).toBe(false);
    expect((await l.consume([{ key: id, cost: 3 }])).allowed).toBe(true);
    expect((await l.consume([{ key: id }])).allowed).toBe(false);
    const fresh = unique();
    expect((await l.consume([{ key: fresh, cost: 11 }])).allowed).toBe(false);
  });

  it("en lägre gräns i fönstret kan inte höjas av ett senare anrop", async () => {
    const id = unique();
    const l = createSharedRateLimiter({ name: "test", limit: 100, windowMs: 60_000 });
    expect((await l.consume([{ key: id, limit: 2 }])).allowed).toBe(true);
    expect((await l.consume([{ key: id, limit: 2 }])).allowed).toBe(true);
    expect((await l.consume([{ key: id }])).allowed).toBe(false);
  });

  it("håller vid samtidiga anrop: exakt gränsen släpps igenom", async () => {
    const id = unique();
    const l = createSharedRateLimiter({ name: "test", limit: 5, windowMs: 60_000 });
    const results = await Promise.all(
      Array.from({ length: 30 }, () => l.consume([{ key: id }, { key: `${id}:b`, limit: 50 }])),
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(5);
  });

  it("fönstret börjar om när det gått ut, och reset nollställer", async () => {
    const id = unique();
    const l = createSharedRateLimiter({ name: "test", limit: 1, windowMs: 300 });
    expect((await l.consume([{ key: id }])).allowed).toBe(true);
    expect((await l.consume([{ key: id }])).allowed).toBe(false);
    await new Promise((r) => setTimeout(r, 400));
    expect((await l.consume([{ key: id }])).allowed).toBe(true);
    expect((await l.consume([{ key: id }])).allowed).toBe(false);
    await l.reset(id);
    expect((await l.consume([{ key: id }])).allowed).toBe(true);
  });

  it("eget fönster per nyckel", async () => {
    const id = unique();
    const l = createSharedRateLimiter({ name: "test", limit: 1, windowMs: 60_000 });
    expect((await l.consume([{ key: id, windowMs: 86_400_000 }])).allowed).toBe(true);
    const denied = await l.consume([{ key: id, windowMs: 86_400_000 }]);
    expect(denied.retryAfterMs).toBeGreaterThan(86_000_000);
  });

  it("gallringen tar bort utgångna fönster", async () => {
    const id = unique();
    const l = createSharedRateLimiter({ name: "test", limit: 1, windowMs: 1 });
    await l.consume([{ key: id }]);
    await new Promise((r) => setTimeout(r, 20));
    expect(await purgeRateLimits()).toBeGreaterThanOrEqual(1);
    const rows = await getServiceDb().execute(
      sql`select 1 from private.rate_limit_buckets where key = ${`test:${id}`}`,
    );
    expect(Array.from(rows)).toHaveLength(0);
  });

  it("utan databas räknas försöken i minnet (inte obegränsat)", async () => {
    const broken = () => {
      throw new Error("ingen databas");
    };
    const l = createSharedRateLimiter({ name: "test", limit: 2, windowMs: 60_000, db: broken });
    expect((await l.consume([{ key: "x" }])).allowed).toBe(true);
    expect((await l.consume([{ key: "x" }])).allowed).toBe(true);
    expect((await l.consume([{ key: "x" }])).allowed).toBe(false);
  });

  it("inloggade och anonyma kan varken läsa, skriva eller anropa räknaren", async () => {
    const db = getServiceDb();
    for (const role of ["authenticated", "anon"]) {
      for (const stmt of [
        sql`select * from private.rate_limit_buckets`,
        sql`delete from private.rate_limit_buckets`,
        sql`select private.rate_limit_reset('login:x')`,
        sql`select private.rate_limit_consume(array['x'], array[1], array[1], array[1000])`,
      ]) {
        const error = await db
          .transaction(async (tx) => {
            await tx.execute(sql.raw(`set local role ${role}`));
            await tx.execute(stmt);
          })
          .then(
            () => null,
            (e: unknown) => e as { cause?: { code?: string } },
          );
        expect(error?.cause?.code).toBe("42501");
      }
    }
  });
});
