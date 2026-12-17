import { describe, expect, it } from "vitest";

import kotlinDefault from "./testing/screen-theme-default.json";
import {
  alphaOf,
  COLOR_KEYS,
  contrastRatio,
  cssColor,
  DEFAULT_THEME,
  defaultTheme,
  hasBannedWord,
  MAX_BANNERS,
  newBanner,
  normalizeColorText,
  parseTheme,
  RADIUS_KEYS,
  resolveConfigTheme,
  rgbHex,
  themeSchema,
  themeWarnings,
  toArgb,
  type ScreenTheme,
  type ThemeImage,
} from "./theme-model";

const T1 = "11111111-1111-4111-8111-111111111111";
const T2 = "22222222-2222-4222-8222-222222222222";

function theme(change: (t: ScreenTheme) => void = () => undefined): ScreenTheme {
  const t = defaultTheme();
  change(t);
  return t;
}

describe("standardtemat", () => {
  it("är appens ScreenTheme.Default (fångad ur ScreenTheme.kt), utan appens egna packbilder", () => {
    const { _source, ...kotlin } = kotlinDefault as typeof kotlinDefault & { _source: string };
    expect(_source).toContain("ScreenTheme.kt");
    const expected = structuredClone(kotlin) as unknown as ScreenTheme;
    // Appens standardbanners pekar på bildfiler i appen; webben skickar bara egna uppladdningar.
    for (const b of expected.hero.banners) b.packs = [];
    expect(DEFAULT_THEME).toEqual(expected);
  });

  it("har 24 färger plus glödens styrka och 7 hörn", () => {
    expect(COLOR_KEYS).toHaveLength(24);
    expect(Object.keys(DEFAULT_THEME.colors)).toHaveLength(25);
    expect(Object.keys(kotlinDefault.colors).sort()).toEqual(
      [...COLOR_KEYS, "spotlightAlpha"].sort(),
    );
    expect(Object.keys(DEFAULT_THEME.radii).sort()).toEqual([...RADIUS_KEYS].sort());
  });

  it("mörk marinblå med Binderlab-blått", () => {
    expect(DEFAULT_THEME.colors.background).toBe("#FF0B1220");
    expect(DEFAULT_THEME.colors.logoBlue).toBe("#FF0A95FF");
  });

  it("går igenom kontrollen oförändrat och ger inga varningar", () => {
    expect(parseTheme(JSON.parse(JSON.stringify(DEFAULT_THEME)))).toEqual(DEFAULT_THEME);
    expect(themeWarnings(DEFAULT_THEME)).toEqual([]);
  });

  it("defaultTheme är en ny kopia", () => {
    const a = defaultTheme();
    a.colors.text = "#FF000000";
    expect(DEFAULT_THEME.colors.text).toBe("#FFF2F5FA");
  });
});

describe("kontrollen", () => {
  it("normaliserar färger till versaler och nekar fel format", () => {
    const t = parseTheme(theme((x) => (x.colors.accent = "#ff0072de")));
    expect(t.colors.accent).toBe("#FF0072DE");
    expect(() => parseTheme(theme((x) => (x.colors.accent = "#0072DE")))).toThrow(/#AARRGGBB/);
    expect(() => parseTheme(theme((x) => (x.colors.accent = "red")))).toThrow();
  });

  it("gränserna för tider, höjd och hörn", () => {
    expect(() => parseTheme(theme((x) => (x.hero.intervalMs = 2_999)))).toThrow(/minst 3000/);
    expect(() => parseTheme(theme((x) => (x.hero.intervalMs = 30_001)))).toThrow(/högst 30000/);
    expect(() => parseTheme(theme((x) => (x.hero.transitionMs = 199)))).toThrow();
    expect(() => parseTheme(theme((x) => (x.hero.transitionMs = 2_001)))).toThrow();
    expect(() => parseTheme(theme((x) => (x.hero.heightFraction = 0.09)))).toThrow();
    expect(() => parseTheme(theme((x) => (x.hero.heightFraction = 0.41)))).toThrow();
    expect(() => parseTheme(theme((x) => (x.hero.maxHeightDp = 119)))).toThrow();
    expect(() => parseTheme(theme((x) => (x.hero.maxHeightDp = 481)))).toThrow();
    expect(() => parseTheme(theme((x) => (x.radii.tile = 41)))).toThrow();
    expect(() => parseTheme(theme((x) => (x.radii.tile = 1.5)))).toThrow();
    expect(() => parseTheme(theme((x) => (x.attract.afterIdleMs = 14_999)))).toThrow();
    expect(() => parseTheme(theme((x) => (x.attract.afterIdleMs = 600_001)))).toThrow();
    expect(() => parseTheme(theme((x) => (x.colors.spotlightAlpha = 1.1)))).toThrow();
    expect(parseTheme(theme((x) => (x.hero.heightFraction = 0.4))).hero.heightFraction).toBe(0.4);
  });

  it("högst 6 banners, 2–4 färger, högst 3 pack, unika id och texter högst 80 tecken", () => {
    expect(() =>
      parseTheme(
        theme((x) => {
          while (x.hero.banners.length <= MAX_BANNERS)
            x.hero.banners.push(newBanner(x.hero.banners));
        }),
      ),
    ).toThrow(/Högst 6/);
    expect(() => parseTheme(theme((x) => (x.hero.banners[0]!.gradient = ["#FF000000"])))).toThrow(
      /Minst 2/,
    );
    expect(() =>
      parseTheme(
        theme((x) => (x.hero.banners[0]!.gradient = Array(5).fill("#FF000000") as string[])),
      ),
    ).toThrow(/Högst 4/);
    expect(() => parseTheme(theme((x) => (x.hero.banners[0]!.packs = [T1, T2, T1, T2])))).toThrow(
      /Högst 3/,
    );
    expect(() => parseTheme(theme((x) => (x.hero.banners[0]!.packs = ["packs/x.webp"])))).toThrow(
      /Okänt pack/,
    );
    expect(() => parseTheme(theme((x) => (x.hero.banners[1]!.id = x.hero.banners[0]!.id)))).toThrow(
      /samma id/,
    );
    expect(() =>
      parseTheme(theme((x) => (x.hero.banners[0]!.headline.sv = "x".repeat(81)))),
    ).toThrow(/80/);
    expect(() =>
      parseTheme(theme((x) => (x.hero.banners[0]!.decor = "STARS" as "CARD"))),
    ).toThrow();
  });

  it("nekar en annan leverantörs namn i alla texter, oavsett skiftläge", () => {
    expect(() => parseTheme(theme((x) => (x.tagline.sv = "Köp via VnDy")))).toThrow(
      /inte är tillåtet/,
    );
    expect(() => parseTheme(theme((x) => (x.hero.banners[2]!.subline.en = "vndy")))).toThrow();
    expect(() => parseTheme(theme((x) => (x.attract.button.sv = "Vndy-kort")))).toThrow();
    expect(hasBannedWord(DEFAULT_THEME)).toBe(false);
  });

  it("nekar okända fält i färgerna genom att ta bort dem, och saknade fält", () => {
    const raw = JSON.parse(JSON.stringify(DEFAULT_THEME)) as Record<string, unknown>;
    delete (raw.colors as Record<string, unknown>).accent;
    expect(themeSchema.safeParse(raw).success).toBe(false);
  });
});

describe("varningar", () => {
  it("för låg kontrast mellan text och bakgrund och på knapparna", () => {
    const w = themeWarnings(
      theme((x) => {
        x.colors.text = "#FF333333";
        x.colors.onAccent = "#FF0072DE";
      }),
    );
    expect(w.some((s) => s.startsWith("Texten mot bakgrunden"))).toBe(true);
    expect(w.some((s) => s.startsWith("Texten på knapparna"))).toBe(true);
  });

  it("det blå ordet måste stå i rubriken", () => {
    const w = themeWarnings(theme((x) => (x.hero.banners[0]!.accentWord.sv = "saknas")));
    expect(w).toEqual(['Banner 1: ordet "saknas" står inte i rubriken (sv).']);
    expect(themeWarnings(theme((x) => (x.hero.banners[0]!.accentWord.sv = "")))).toEqual([]);
  });

  it("kontrasten följer WCAG", () => {
    expect(contrastRatio("#FFFFFFFF", "#FF000000")).toBeCloseTo(21, 5);
    // Appens kommentar: vitt på 0x0072DE är 4,7:1.
    expect(contrastRatio("#FFFFFFFF", "#FF0072DE")).toBeCloseTo(4.7, 1);
  });
});

describe("färger i webbläsaren", () => {
  it("ARGB ↔ fältet för färg och alfa", () => {
    expect(rgbHex("#800A95FF")).toBe("#0a95ff");
    expect(alphaOf("#800A95FF")).toBe(128);
    expect(toArgb("#0a95ff", 128)).toBe("#800A95FF");
    expect(toArgb("#0a95ff")).toBe("#FF0A95FF");
    expect(cssColor("#FF0A95FF")).toBe("rgba(10, 149, 255, 1)");
    expect(cssColor("#FF0A95FF", 0.5)).toBe("rgba(10, 149, 255, 0.5)");
    expect(normalizeColorText(" #0a95ff ")).toBe("#FF0A95FF");
    expect(normalizeColorText("#800a95ff")).toBe("#800A95FF");
    expect(normalizeColorText("blå")).toBeNull();
  });
});

describe("temat i automatens config", () => {
  it("packen blir bildadresser, titlar utan bild hoppas över, bilderna listas en gång", () => {
    const img: ThemeImage = {
      url: "https://bilder.example/kiosk-media/org/aa.webp",
      sha256: "a".repeat(64),
      contentType: "image/webp",
    };
    const t = parseTheme(
      theme((x) => {
        x.hero.banners[0]!.packs = [T1, T2];
        x.hero.banners[1]!.packs = [T1];
      }),
    );
    const out = resolveConfigTheme(t, {
      themeId: "tema-1",
      updatedAt: "2026-12-17T10:00:00.000Z",
      images: new Map([[T1, img]]),
    });
    expect(out.themeId).toBe("tema-1");
    expect(out.themeUpdatedAt).toBe("2026-12-17T10:00:00.000Z");
    expect(out.hero.banners[0]!.packs).toEqual([img.url]);
    expect(out.hero.banners[1]!.packs).toEqual([img.url]);
    expect(out.hero.banners[2]!.packs).toEqual([]);
    expect(out.images).toEqual([img]);
    expect(out.colors).toEqual(t.colors);
    // Inga adresser till appens eller webbens egna packbilder.
    expect(JSON.stringify(out)).not.toMatch(/\/packs\//);
  });
});
