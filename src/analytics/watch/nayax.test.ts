import { describe, expect, it } from "vitest";

import {
  NAYAX_ERROR_MINUTES,
  NAYAX_STALE_MINUTES,
  nayaxLine,
  watchLines,
  type NayaxChannelFacts,
  type NayaxSourceFacts,
} from "./index";

const NOW = new Date("2026-12-06T12:00:00Z");
const ago = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString();
const when = (iso: string) => `<${iso.slice(11, 16)}>`;

const channel = (over: Partial<NayaxChannelFacts> = {}): NayaxChannelFacts => ({
  kind: "lynx",
  savedAt: ago(24 * 60),
  lastOkAt: ago(3),
  lastErrorAt: null,
  lastError: null,
  halted: false,
  haltedReason: null,
  tested: true,
  ...over,
});

const source = (channels: NayaxChannelFacts[]): NayaxSourceFacts => ({
  id: "n1",
  createdAt: ago(48 * 60),
  channels,
});

describe("Nayax i vakten", () => {
  it("allt fungerar: ingen rad", () => {
    expect(nayaxLine(source([channel()]), NOW, when)).toBeNull();
    expect(nayaxLine(source([]), NOW, when)).toBeNull();
  });

  it("stoppad inloggning: kritiskt direkt, med länk till Nayax i Datakällor", () => {
    const line = nayaxLine(
      source([
        channel({
          kind: "login",
          lastOkAt: ago(1),
          halted: true,
          haltedReason: "Nayax godtog inte den nya inloggningen (401).",
        }),
      ]),
      NOW,
      when,
    );
    expect(line).toMatchObject({
      key: "nayax:n1",
      level: "critical",
      title: "Hämtningen från Nayax är stoppad",
      href: "/datakallor#nayax",
      action: "Testa inloggningen",
    });
    expect(line!.detail).toContain("Nayax godtog inte den nya inloggningen (401).");
  });

  it(`fel efter senaste lyckade hämtningen: kritiskt först efter ${NAYAX_ERROR_MINUTES} min`, () => {
    const early = channel({
      lastOkAt: ago(14),
      lastErrorAt: ago(1),
      lastError: "Nayax nekade token (401).",
    });
    expect(nayaxLine(source([early]), NOW, when)).toBeNull();
    const late = { ...early, lastOkAt: ago(16) };
    const line = nayaxLine(source([late]), NOW, when);
    expect(line).toMatchObject({ key: "nayax:n1", level: "critical" });
    expect(line!.title).toBe(`Köpen har inte hämtats från Nayax sedan <${ago(16).slice(11, 16)}>`);
    expect(line!.detail).toContain("Nayax svarar med fel: Nayax nekade token (401).");
    // Ett gammalt fel före den lyckade hämtningen räknas inte.
    expect(
      nayaxLine(source([channel({ lastOkAt: ago(5), lastErrorAt: ago(20) })]), NOW, when),
    ).toBeNull();
  });

  it(`ingen lyckad hämtning på ${NAYAX_STALE_MINUTES} min medan token eller inloggning är sparad`, () => {
    expect(nayaxLine(source([channel({ lastOkAt: ago(29) })]), NOW, when)).toBeNull();
    const line = nayaxLine(source([channel({ lastOkAt: ago(31) })]), NOW, when);
    expect(line).toMatchObject({ key: "nayax:n1", level: "critical" });
    expect(line!.detail).toContain("Hämtningen körs inte just nu.");
    // Aldrig lyckad: räknas från att token sparades.
    const never = nayaxLine(source([channel({ lastOkAt: null, savedAt: ago(40) })]), NOW, when);
    expect(never?.title).toBe("Köpen har aldrig hämtats från Nayax");
    expect(
      nayaxLine(source([channel({ lastOkAt: null, savedAt: ago(10) })]), NOW, when),
    ).toBeNull();
  });

  it("en inloggning som inte är testad hämtar inget: säg det", () => {
    const line = nayaxLine(
      source([channel({ kind: "login", lastOkAt: null, savedAt: ago(45), tested: false })]),
      NOW,
      when,
    );
    expect(line?.detail).toContain("Inloggningen är inte testad");
    expect(line?.action).toBe("Testa inloggningen");
  });

  it("finns med i vaktens rader, kritiska först", () => {
    const lines = watchLines(
      {
        reach: null,
        selfCheck: null,
        sync: [],
        alertRun: null,
        nayax: [source([channel({ kind: "login", halted: true })])],
      },
      NOW,
      when,
    );
    expect(lines.map((l) => l.key)).toEqual(["nayax:n1"]);
  });

  it("ett sätt fungerar och det andra inte: en varning, utan att lova reservvägen", () => {
    const halted = channel({
      kind: "login",
      halted: true,
      haltedReason: "Nayax godtog inte den nya inloggningen (401).",
    });
    const line = nayaxLine(source([channel(), halted]), NOW, when);
    expect(line).toMatchObject({ key: "nayax:n1", level: "warning", action: "Testa inloggningen" });
    expect(line!.detail).not.toContain("räknas från Awish");
    expect(line!.detail).toContain("Köpen hämtas fortfarande med token (Nayax API).");
    // Token står still medan inloggningen fungerar.
    const stale = nayaxLine(
      source([channel({ lastOkAt: ago(45) }), channel({ kind: "login", lastOkAt: ago(2) })]),
      NOW,
      when,
    );
    expect(stale?.level).toBe("warning");
    expect(stale!.detail).toContain("Köpen hämtas fortfarande med inloggningen.");
    // Den andra är nysparad och har inte hämtat något än: räknas inte som fungerande.
    expect(
      nayaxLine(
        source([
          channel({ lastOkAt: ago(45) }),
          channel({ kind: "login", lastOkAt: null, savedAt: ago(5), tested: false }),
        ]),
        NOW,
        when,
      )?.level,
    ).toBe("critical");
    // Båda står still: kritiskt.
    expect(nayaxLine(source([channel({ lastOkAt: ago(45) }), halted]), NOW, when)?.level).toBe(
      "critical",
    );
  });
});
