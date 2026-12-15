import { describe, expect, it } from "vitest";

import { scheduledJobLine, scheduledJobLines, watchLines, type ScheduledJobFacts } from "./index";

const NOW = new Date("2026-12-15T08:00:00.000Z");
const when = (iso: string) => `[${iso}]`;
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();

describe("de schemalagda jobben (vakten)", () => {
  it("inget anrop från schemat alls: ingen rad (lokalt, i CI)", () => {
    const f: ScheduledJobFacts = { job: "bokforing", lastSuccessAt: null, firstCallAt: null };
    expect(scheduledJobLine(f, NOW, when)).toBeNull();
  });

  it("dagligt jobb: lyckat för 47 timmar sedan är i tid, 49 timmar larmar", () => {
    const ok = { job: "ai", lastSuccessAt: hoursAgo(47), firstCallAt: hoursAgo(300) } as const;
    expect(scheduledJobLine(ok, NOW, when)).toBeNull();
    const late = scheduledJobLine({ ...ok, lastSuccessAt: hoursAgo(49) }, NOW, when);
    expect(late).toMatchObject({
      key: "jobb:ai",
      level: "critical",
      title: `AI-rådgivaren har inte gått igenom sedan [${hoursAgo(49)}]`,
    });
  });

  it("veckojobb: sju dygn är i tid, nio dygn larmar", () => {
    const f = { job: "vecka", firstCallAt: hoursAgo(30 * 24) } as const;
    expect(scheduledJobLine({ ...f, lastSuccessAt: hoursAgo(7 * 24) }, NOW, when)).toBeNull();
    expect(scheduledJobLine({ ...f, lastSuccessAt: hoursAgo(9 * 24) }, NOW, when)?.key).toBe(
      "jobb:vecka",
    );
  });

  it("aldrig lyckat: räknas från första anropet", () => {
    const fresh = { job: "bokforing", lastSuccessAt: null, firstCallAt: hoursAgo(10) } as const;
    expect(scheduledJobLine(fresh, NOW, when)).toBeNull();
    const line = scheduledJobLine({ ...fresh, firstCallAt: hoursAgo(14 * 24) }, NOW, when);
    expect(line?.title).toBe(
      `Bokföringen har inte gått igenom sedan [${hoursAgo(336)}] eller tidigare`,
    );
  });

  it("säger varför: körningen misslyckades, blev aldrig klar, eller schemats svar", () => {
    const base = { job: "ai", lastSuccessAt: hoursAgo(72), firstCallAt: hoursAgo(300) } as const;
    const failed = scheduledJobLine(
      {
        ...base,
        lastRun: {
          startedAt: hoursAgo(3),
          finishedAt: hoursAgo(3),
          ok: false,
          error: "Nyckeln är ogiltig.",
        },
      },
      NOW,
      when,
    );
    expect(failed?.detail).toContain(
      `Senaste körningen [${hoursAgo(3)}] misslyckades: Nyckeln är ogiltig.`,
    );
    const stuck = scheduledJobLine(
      { ...base, lastRun: { startedAt: hoursAgo(3), finishedAt: null, ok: false, error: null } },
      NOW,
      when,
    );
    expect(stuck?.detail).toContain("men blev aldrig klar.");
    const cut = scheduledJobLine(
      {
        ...base,
        lastCall: { calledAt: hoursAgo(4), statusCode: null, timedOut: false, error: "HTTP2" },
      },
      NOW,
      when,
    );
    expect(cut?.detail).toContain("men fick inget svar.");
  });

  it("raderna i fast ordning, bara för jobb som inte går igenom", () => {
    const facts: ScheduledJobFacts[] = [
      { job: "vecka", lastSuccessAt: hoursAgo(10 * 24), firstCallAt: hoursAgo(700) },
      { job: "awish", lastSuccessAt: hoursAgo(0.1), firstCallAt: hoursAgo(700) },
      { job: "bokforing", lastSuccessAt: null, firstCallAt: hoursAgo(700) },
      { job: "kontroll", lastSuccessAt: hoursAgo(2), firstCallAt: hoursAgo(700) },
      { job: "ai", lastSuccessAt: hoursAgo(2), firstCallAt: hoursAgo(700) },
    ];
    expect(scheduledJobLines(facts, NOW, when).map((l) => l.key)).toEqual([
      "jobb:bokforing",
      "jobb:vecka",
    ]);
    expect(scheduledJobLines(null, NOW, when)).toEqual([]);
  });

  it("Awish-synken: en timme utan lyckad körning larmar", () => {
    const f = { job: "awish", firstCallAt: hoursAgo(700) } as const;
    expect(scheduledJobLine({ ...f, lastSuccessAt: hoursAgo(0.5) }, NOW, when)).toBeNull();
    expect(scheduledJobLine({ ...f, lastSuccessAt: hoursAgo(2) }, NOW, when)?.key).toBe(
      "jobb:awish",
    );
  });

  it("ingår i vaktens rader", () => {
    const lines = watchLines(
      {
        reach: null,
        selfCheck: null,
        sync: [],
        alertRun: null,
        jobs: [{ job: "bokforing", lastSuccessAt: null, firstCallAt: hoursAgo(700) }],
      },
      NOW,
      when,
    );
    expect(lines.map((l) => l.key)).toEqual(["jobb:bokforing"]);
  });

  it("en orsak ger ett larm: kontrollens och Awish-schemats äldre rader ersätter jobbens", () => {
    const failed = { calledAt: hoursAgo(1), statusCode: 401, timedOut: false };
    const jobs: ScheduledJobFacts[] = [
      { job: "awish", lastSuccessAt: hoursAgo(3), firstCallAt: hoursAgo(700) },
      { job: "kontroll", lastSuccessAt: hoursAgo(72), firstCallAt: hoursAgo(700) },
      { job: "bokforing", lastSuccessAt: hoursAgo(72), firstCallAt: hoursAgo(700) },
    ];
    const both = watchLines(
      {
        reach: null,
        selfCheck: { lastScheduledAt: hoursAgo(72), organizationCreatedAt: hoursAgo(700) },
        sync: [],
        alertRun: null,
        awishCron: [failed, failed, failed],
        jobs,
      },
      NOW,
      when,
    ).map((l) => l.key);
    expect(both).toContain("kontroll");
    expect(both).toContain("schema:awish");
    expect(both).toContain("jobb:bokforing");
    expect(both).not.toContain("jobb:kontroll");
    expect(both).not.toContain("jobb:awish");

    // Utan de äldre raderna larmar jobbens egna.
    const only = watchLines(
      { reach: null, selfCheck: null, sync: [], alertRun: null, awishCron: [], jobs },
      NOW,
      when,
    ).map((l) => l.key);
    expect(only).toEqual(["jobb:awish", "jobb:kontroll", "jobb:bokforing"]);
  });
});
