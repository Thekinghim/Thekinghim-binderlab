import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { SYSTEM_REMINDER_HOURS, systemNotifyReason } = await import("./system-alerts");

const NOW = new Date("2026-12-06T12:00:00Z");
const ago = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();

const seen = {
  created: false,
  previousSeverity: "warning" as const,
  notifiedSeverity: "warning" as const,
  lastNotifiedAt: ago(1),
  acknowledgedAt: null,
};

describe("när ett systemlarm aviseras", () => {
  it("nytt larm: 'new'", () => {
    expect(
      systemNotifyReason(
        { ...seen, created: true, previousSeverity: null, notifiedSeverity: null },
        "warning",
        NOW,
      ),
    ).toBe("new");
  });

  it("samma allvar igen strax efter: ingenting", () => {
    expect(systemNotifyReason(seen, "warning", NOW)).toBeNull();
  });

  it("varning som blir kritisk: 'escalated', även när varningen inte nådde någon", () => {
    expect(systemNotifyReason(seen, "critical", NOW)).toBe("escalated");
    // Prenumerationen ville bara ha kritiska: varningen aviserades aldrig.
    expect(
      systemNotifyReason(
        { ...seen, notifiedSeverity: null, lastNotifiedAt: null },
        "critical",
        NOW,
      ),
    ).toBe("escalated");
    // Redan aviserad som kritisk (fladder kritisk → varning → kritisk): ingen ny.
    expect(
      systemNotifyReason(
        { ...seen, previousSeverity: "warning", notifiedSeverity: "critical" },
        "critical",
        NOW,
      ),
    ).toBeNull();
  });

  it(`kritiskt och öppet: påminnelse var ${SYSTEM_REMINDER_HOURS}:e timme, inte efter kvittering`, () => {
    const critical = {
      ...seen,
      previousSeverity: "critical" as const,
      notifiedSeverity: "critical" as const,
    };
    expect(
      systemNotifyReason({ ...critical, lastNotifiedAt: ago(5.9) }, "critical", NOW),
    ).toBeNull();
    expect(systemNotifyReason({ ...critical, lastNotifiedAt: ago(6) }, "critical", NOW)).toBe(
      "reminder",
    );
    expect(
      systemNotifyReason(
        { ...critical, lastNotifiedAt: ago(7), acknowledgedAt: ago(2) },
        "critical",
        NOW,
      ),
    ).toBeNull();
    // Varningar påminns inte.
    expect(systemNotifyReason({ ...seen, lastNotifiedAt: ago(30) }, "warning", NOW)).toBeNull();
    // Aldrig aviserat (ingen nåddes): ingen påminnelse om något som inte sades.
    expect(
      systemNotifyReason(
        { ...critical, notifiedSeverity: null, lastNotifiedAt: null },
        "critical",
        NOW,
      ),
    ).toBeNull();
  });

  it("sedd igen men utan läget före (två körningar samtidigt): ingen ny avisering", () => {
    // Den andra körningen ser inte raden som den första just skapade: den första aviserar.
    expect(
      systemNotifyReason(
        { ...seen, previousSeverity: null, notifiedSeverity: null, lastNotifiedAt: null },
        "critical",
        NOW,
      ),
    ).toBeNull();
  });
});
