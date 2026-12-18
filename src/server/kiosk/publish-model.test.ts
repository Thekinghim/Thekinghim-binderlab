import { describe, expect, it } from "vitest";

import { configFingerprint, type ConfigBody, type ConfigSlot } from "./config-model";
import { publishDiff } from "./publish-model";
import { DEFAULT_THEME, resolveConfigTheme } from "./theme-model";

const slot = (code: string, over: Partial<ConfigSlot> = {}): ConfigSlot => ({
  code,
  motorAddr: 1,
  motorSlot: 0,
  titleId: "t-1",
  title: "Testtitel",
  name: "Testtitel",
  priceOre: 6900,
  capacity: 8,
  hidden: false,
  stopped: false,
  category: null,
  isPopular: false,
  isNew: false,
  imageUrl: null,
  ...over,
});

const body = (over: Partial<ConfigBody> = {}): ConfigBody => ({
  schema: 1,
  revision: 1,
  publishedAt: "2026-12-01T10:00:00.000Z",
  machine: { code: "TST-01", name: "Testautomat", stopped: false, stoppedReason: null },
  slots: [slot("A1")],
  commands: [],
  decisions: [],
  theme: null,
  ...over,
});

describe("publishDiff", () => {
  it("första versionen räknar facken", () => {
    expect(publishDiff(null, body({ slots: [slot("A1"), slot("A2")] }))).toEqual([
      "Facken skickas till automaten (2 st).",
    ]);
  });

  it("stopp och start av automaten", () => {
    const stopped = body({
      machine: { ...body().machine, stopped: true, stoppedReason: "Service" },
    });
    expect(publishDiff(body(), stopped)).toEqual(["Automaten stoppas: Service"]);
    expect(publishDiff(stopped, body())).toEqual(["Automaten startas igen."]);
  });

  it("ändringar per fack i fackordning", () => {
    const prev = body({ slots: [slot("A1"), slot("A10"), slot("A2")] });
    const next = body({
      slots: [
        slot("A1", { priceOre: 0, capacity: 10 }),
        slot("A2", { titleId: "t-2", title: "Annan", name: "Annan", stopped: true, hidden: true }),
        slot("B1", { title: "Ny", name: "Ny" }),
      ],
    });
    const lines = publishDiff(prev, next);
    expect(lines).toEqual([
      expect.stringMatching(/^A1: pris 69\s?kr → ej i försäljning\.$/),
      "A1: kapacitet 8 → 10.",
      "A2: Testtitel → Annan.",
      "A2 stoppas.",
      "A2 döljs.",
      "Fack A10 tas bort.",
      "Nytt fack B1: Ny.",
    ]);
  });

  it("utan kronor syns inga prisrader", () => {
    const next = body({ slots: [slot("A1", { priceOre: 4900 })] });
    expect(publishDiff(body(), next, { showPrices: false })).toEqual([]);
    expect(publishDiff(body(), next, { showPrices: true })).toHaveLength(1);
  });

  it("bara nya kommandon listas", () => {
    const c1 = { id: "c1", slot: "A1", kind: "refill" as const, quantity: 3, expectedQuantity: 2 };
    const c2 = { id: "c2", slot: "A1", kind: "waste" as const, quantity: 1, expectedQuantity: 5 };
    const lines = publishDiff(body({ commands: [c1] }), body({ commands: [c1, c2] }));
    expect(lines).toEqual(["Svinn −1 i A1."]);
  });

  it("fingeravtrycket ändras med utkastet men inte med versionen", () => {
    const a = body();
    expect(configFingerprint(a)).toBe(
      configFingerprint({ ...a, revision: 9, publishedAt: "2026-12-02T00:00:00Z" }),
    );
    expect(configFingerprint(a)).not.toBe(
      configFingerprint(body({ slots: [slot("A1", { priceOre: 7900 })] })),
    );
  });

  it("en ny, bytt eller borttagen bild är en ändring (och ändrar fingeravtrycket)", () => {
    const img = (sha: string) => ({
      imageUrl: `https://bilder.example.test/${sha}.png`,
      imageSha256: sha.repeat(64).slice(0, 64),
    });
    const withImage = body({ slots: [slot("A1", img("a")), slot("A2")] });
    const prev = body({ slots: [slot("A1"), slot("A2")] });
    expect(publishDiff(prev, withImage)).toEqual(["A1: ny bild."]);
    expect(configFingerprint(withImage)).not.toBe(configFingerprint(prev));
    expect(publishDiff(withImage, body({ slots: [slot("A1", img("b")), slot("A2")] }))).toEqual([
      "A1: bytt bild.",
    ]);
    expect(publishDiff(withImage, prev)).toEqual(["A1: bilden tas bort."]);
    // Samma bild (samma sha256) på en ny adress är ingen ändring att visa.
    const moved = body({
      slots: [
        slot("A1", { ...img("a"), imageUrl: "https://annan.example.test/a.png" }),
        slot("A2"),
      ],
    });
    expect(publishDiff(withImage, moved)).toEqual([]);
    // Första versionen räknar fortfarande bara facken.
    expect(publishDiff(null, withImage)).toEqual(["Facken skickas till automaten (2 st)."]);
  });

  it("skärmens tema: skickas, uppdateras och tas bort", () => {
    const theme = resolveConfigTheme(DEFAULT_THEME, {
      themeId: "tema-1",
      updatedAt: "2026-12-01T10:00:00.000Z",
      images: new Map(),
    });
    const later = { ...theme, themeUpdatedAt: "2026-12-02T10:00:00.000Z" };
    expect(publishDiff(body(), body({ theme }))).toEqual(["Skärmens tema skickas."]);
    expect(publishDiff(body({ theme }), body({ theme: later }))).toEqual([
      "Skärmens tema uppdateras.",
    ]);
    expect(
      publishDiff(body({ theme }), body({ theme: JSON.parse(JSON.stringify(theme)) })),
    ).toEqual([]);
    expect(publishDiff(body({ theme }), body())).toEqual([
      "Skärmens tema tas bort (automaten använder sitt eget).",
    ]);
  });
});
