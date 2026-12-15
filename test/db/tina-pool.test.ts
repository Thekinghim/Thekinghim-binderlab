/**
 * Poolen efter en frysning (src/db/client.ts, retireAfterThaw): nytt arbete får en ny pool,
 * men den gamla stängs inte. Ett jobb som redan har den (cron-routerna, t.ex. den dagliga
 * kontrollen) kör klart: frågor på väg blir klara och nästa fråga på samma pool går också.
 * Förut revs den gamla poolen efter 10 s och jobbets frågor avbröts eller avvisades.
 */

import { sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";

import { getServiceDb, retireAfterThaw, type Db } from "@/db/client";

const retired: Db[] = [];

afterAll(async () => {
  await Promise.all(retired.map((d) => d.$client.end({ timeout: 5 })));
});

describe("frysningen byter pool utan att stänga den gamla", () => {
  it("en fråga på väg blir klar, och jobbet kan fortsätta på samma pool", async () => {
    const old = getServiceDb();
    retired.push(old);
    const slow = old.execute(sql`select pg_sleep(1.2), 1 as n`);
    retireAfterThaw();

    const fresh = getServiceDb();
    expect(fresh).not.toBe(old);
    expect(Array.from(await fresh.execute(sql`select 2 as n`))).toEqual([{ n: 2 }]);

    // Längre än den gamla graceperioden hade spelat roll för en lång fråga: den blir klar.
    expect(Array.from(await slow)).toEqual([{ pg_sleep: "", n: 1 }]);
    // Jobbet som höll den gamla poolen ställer nästa fråga: den avvisas inte.
    expect(Array.from(await old.execute(sql`select 3 as n`))).toEqual([{ n: 3 }]);
    expect(old.$client.stats.connections).toBeGreaterThan(0);
  });
});
