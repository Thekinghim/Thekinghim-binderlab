/**
 * Skärmens tema för Egen app (kundskärmen i automaten): samma fält och standardvärden som
 * ScreenTheme.kt i appen (ui/theme/ScreenTheme.kt). Ren kod: används av temaredigeraren i
 * webbläsaren, av servern när temat sparas (src/server/kiosk/theme.ts) och när det skickas
 * till automaten (theme-config.ts). Se docs/automat-api.md.
 *
 * - Färger är "#AARRGGBB" (ARGB som i appen, där de blir Long 0xAARRGGBB).
 * - `packs` i en banner är titlarnas id här; i automatens config blir de bildadresser till
 *   våra egna uppladdade bilder (kiosk-media), aldrig public/packs.
 * - Standardtemat har inga pack i bannrarna: appens egna standardbilder är filer i appen, och
 *   en banner utan pack får automatens första pack i lager (HeroSettings.forStock).
 */

import { z } from "zod";

// ---------------------------------------------------------------------------
// Fälten
// ---------------------------------------------------------------------------

/** De 24 färgerna (ARGB), i samma ordning som ScreenColors. spotlightAlpha är ett tal. */
export const COLOR_KEYS = [
  "background",
  "surface",
  "surfaceRaised",
  "border",
  "borderStrong",
  "text",
  "textMuted",
  "textFaint",
  "accent",
  "accentDeep",
  "onAccent",
  "accentText",
  "logoBlue",
  "warning",
  "onWarning",
  "danger",
  "dangerBackground",
  "success",
  "soldOut",
  "spotlight",
  "popularBackground",
  "onPopular",
  "simulatorBackground",
  "simulatorText",
] as const;
export type ColorKey = (typeof COLOR_KEYS)[number];

export const RADIUS_KEYS = ["badge", "button", "card", "tile", "hero", "cta", "dock"] as const;
export type RadiusKey = (typeof RADIUS_KEYS)[number];

export const DECORS = ["CARD", "WINTER", "NONE"] as const;
export type BannerDecor = (typeof DECORS)[number];

export const MAX_BANNERS = 6;
export const MAX_TEXT = 80;
/** Största temat som sparas (databasen säger BL148 över detta). */
export const MAX_THEME_BYTES = 64 * 1024;

const ARGB = /^#[0-9A-F]{8}$/;

const argb = z
  .string()
  .trim()
  .transform((v) => v.toUpperCase())
  .refine((v) => ARGB.test(v), "Färgen ska vara #AARRGGBB.");

const text = (label: string) =>
  z.string().trim().max(MAX_TEXT, `${label}: högst ${MAX_TEXT} tecken.`);

const localized = (label: string) => z.object({ sv: text(label), en: text(label) });

const intIn = (label: string, min: number, max: number) =>
  z
    .number({ message: `${label} ska vara ett tal.` })
    .int(`${label} ska vara ett heltal.`)
    .min(min, `${label}: minst ${min}.`)
    .max(max, `${label}: högst ${max}.`);

const numIn = (label: string, min: number, max: number) =>
  z
    .number({ message: `${label} ska vara ett tal.` })
    .min(min, `${label}: minst ${min}.`)
    .max(max, `${label}: högst ${max}.`);

const colorsShape = Object.fromEntries(COLOR_KEYS.map((k) => [k, argb])) as Record<
  ColorKey,
  typeof argb
>;

export const bannerSchema = z.object({
  id: z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "Bannerns id: små bokstäver, siffror och bindestreck."),
  label: localized("Etiketten"),
  headline: localized("Rubriken"),
  accentWord: localized("Ordet i blått"),
  subline: localized("Undertexten"),
  gradient: z
    .array(argb)
    .min(2, "Minst 2 färger i bakgrunden.")
    .max(4, "Högst 4 färger i bakgrunden."),
  packs: z.array(z.string().uuid("Okänt pack.")).max(3, "Högst 3 pack per banner."),
  decor: z.enum(DECORS),
});

export const themeSchema = z
  .object({
    colors: z.object({
      ...colorsShape,
      spotlightAlpha: numIn("Glödens styrka", 0, 1),
    }),
    radii: z.object(
      Object.fromEntries(RADIUS_KEYS.map((k) => [k, intIn("Hörnet", 0, 40)])) as Record<
        RadiusKey,
        z.ZodNumber
      >,
    ),
    tagline: localized("Undertiteln"),
    hero: z.object({
      enabled: z.boolean(),
      intervalMs: intIn("Tid per banner", 3_000, 30_000),
      transitionMs: intIn("Bytets längd", 200, 2_000),
      heightFraction: numIn("Bannerns höjd", 0.1, 0.4),
      maxHeightDp: intIn("Största höjd", 120, 480),
      banners: z.array(bannerSchema).max(MAX_BANNERS, `Högst ${MAX_BANNERS} banners.`),
    }),
    attract: z.object({
      enabled: z.boolean(),
      afterIdleMs: intIn("Tid utan tryck", 15_000, 600_000),
      panelIntervalMs: intIn("Tid per panel", 3_000, 30_000),
      headline: localized("Rubriken"),
      accentWord: localized("Ordet i blått"),
      subline: localized("Undertexten"),
      button: localized("Knappen"),
    }),
  })
  .superRefine((theme, ctx) => {
    const ids = theme.hero.banners.map((b) => b.id);
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({
        code: "custom",
        message: "Två banners har samma id.",
        path: ["hero", "banners"],
      });
    }
    if (hasBannedWord(theme)) {
      ctx.addIssue({ code: "custom", message: "Temat innehåller ett ord som inte är tillåtet." });
    }
  });

export type ScreenTheme = z.infer<typeof themeSchema>;
export type ScreenThemeInput = z.input<typeof themeSchema>;
export type HeroBanner = ScreenTheme["hero"]["banners"][number];
export type Localized = { sv: string; en: string };

// ---------------------------------------------------------------------------
// Standardtemat (ScreenTheme.Default i appen)
// ---------------------------------------------------------------------------

const L = (sv: string, en: string): Localized => ({ sv, en });

export const DEFAULT_THEME: ScreenTheme = {
  colors: {
    background: "#FF0B1220",
    surface: "#FF121D33",
    surfaceRaised: "#FF18263F",
    border: "#FF24344F",
    borderStrong: "#FF34486B",
    text: "#FFF2F5FA",
    textMuted: "#FFAAB7CD",
    textFaint: "#FF8593AD",
    accent: "#FF0072DE",
    accentDeep: "#FF0067D1",
    onAccent: "#FFFFFFFF",
    accentText: "#FF4DB2FF",
    logoBlue: "#FF0A95FF",
    warning: "#FFFFC145",
    onWarning: "#FF251A00",
    danger: "#FFFF6B6B",
    dangerBackground: "#FF3A1218",
    success: "#FF3DD68C",
    soldOut: "#FF5A6781",
    spotlight: "#FF0A95FF",
    spotlightAlpha: 0.5,
    popularBackground: "#FFEAF2FF",
    onPopular: "#FF0B1220",
    simulatorBackground: "#FF221C0C",
    simulatorText: "#FFFFCB5C",
  },
  radii: { badge: 6, button: 10, card: 12, tile: 14, hero: 18, cta: 16, dock: 22 },
  tagline: L("Pokémon-kort direkt ur automaten", "Pokémon cards from the machine"),
  hero: {
    enabled: true,
    intervalMs: 7_000,
    transitionMs: 900,
    heightFraction: 0.21,
    maxHeightDp: 300,
    banners: [
      {
        id: "next-hit",
        label: L("Pokémon TCG", "Pokémon TCG"),
        headline: L("Nästa hit väntar här.", "Your next hit is waiting."),
        accentWord: L("hit", "hit"),
        subline: L("Boosters direkt ur automaten.", "Boosters straight from the machine."),
        gradient: ["#FF0B1426", "#FF0C2148", "#FF0B3A78"],
        packs: [],
        decor: "CARD",
      },
      {
        id: "christmas",
        label: L("Julklappstips", "Gift idea"),
        headline: L("Julklappen till samlaren", "The gift for every collector"),
        accentWord: L("samlaren", "collector"),
        subline: L(
          "Färdig julklapp – direkt ur automaten.",
          "A ready-made gift, straight from the machine.",
        ),
        gradient: ["#FF0B1426", "#FF101C45", "#FF15306E"],
        packs: [],
        decor: "WINTER",
      },
      {
        id: "tap-to-pay",
        label: L("Betala med kort", "Pay by card"),
        headline: L("Välj, blippa och öppna.", "Pick, tap and open."),
        accentWord: L("blippa", "tap"),
        subline: L("Kort eller mobil – klart på sekunder.", "Card or phone – done in seconds."),
        gradient: ["#FF0B1426", "#FF08264A", "#FF064A86"],
        packs: [],
        decor: "CARD",
      },
    ],
  },
  attract: {
    enabled: true,
    afterIdleMs: 60_000,
    panelIntervalMs: 6_000,
    headline: L("Nästa hit väntar här.", "Your next hit is waiting."),
    accentWord: L("hit", "hit"),
    subline: L("Välj, blippa kortet och öppna direkt.", "Pick, tap your card and open right away."),
    button: L("Tryck för att handla", "Tap to shop"),
  },
};

/** En ny kopia av standardtemat ("Återställ"). */
export function defaultTheme(): ScreenTheme {
  return structuredClone(DEFAULT_THEME);
}

/** En ny banner med standardtexter och ett id som inte finns i listan. */
export function newBanner(existing: readonly { id: string }[]): HeroBanner {
  const taken = new Set(existing.map((b) => b.id));
  let n = existing.length + 1;
  while (taken.has(`banner-${n}`)) n += 1;
  return {
    id: `banner-${n}`,
    label: L("Nyhet", "New"),
    headline: L("Nya pack i automaten.", "New packs in the machine."),
    accentWord: L("Nya", "New"),
    subline: L("Välj, blippa och öppna.", "Pick, tap and open."),
    gradient: ["#FF0B1426", "#FF0C2148", "#FF0B3A78"],
    packs: [],
    decor: "CARD",
  };
}

// ---------------------------------------------------------------------------
// Regler
// ---------------------------------------------------------------------------

const BANNED = /vndy/i;

function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) strings(v, out);
  else if (value && typeof value === "object")
    for (const v of Object.values(value)) strings(v, out);
  return out;
}

/** Står ett otillåtet ord (en annan leverantörs namn) i någon text i temat? */
export function hasBannedWord(theme: unknown): boolean {
  return strings(theme).some((s) => BANNED.test(s));
}

/** Kontrollerar ett tema; felen är svenska och visas som de är. */
export function parseTheme(raw: unknown): ScreenTheme {
  const theme = themeSchema.parse(raw);
  if (new TextEncoder().encode(JSON.stringify(theme)).byteLength > MAX_THEME_BYTES) {
    throw new z.ZodError([
      { code: "custom", message: "Temat är för stort.", path: [], input: raw },
    ]);
  }
  return theme;
}

/** RGB (0–255) ur "#AARRGGBB" (alfan räknas inte). */
export function rgbOf(color: string): [number, number, number] {
  const v = color.replace("#", "");
  return [parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16), parseInt(v.slice(6, 8), 16)];
}

function luminance([r, g, b]: [number, number, number]): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** WCAG-kontrasten mellan två färger (1–21). */
export function contrastRatio(a: string, b: string): number {
  const la = luminance(rgbOf(a));
  const lb = luminance(rgbOf(b));
  const [hi, lo] = la > lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

const MIN_CONTRAST = 4.5;

function accentMissing(headline: string, word: string): boolean {
  const w = word.trim();
  return w.length > 0 && !headline.toLowerCase().includes(w.toLowerCase());
}

/**
 * Varningar som inte stoppar sparandet: för låg kontrast (text mot bakgrund och text på
 * accenten, under 4,5:1) och ett blått ord som inte står i rubriken.
 */
export function themeWarnings(theme: ScreenTheme): string[] {
  const out: string[] = [];
  const c = theme.colors;
  const pairs: [string, string, string][] = [
    ["Texten mot bakgrunden", c.text, c.background],
    ["Texten mot rutorna", c.text, c.surface],
    ["Texten på knapparna", c.onAccent, c.accent],
  ];
  for (const [label, fg, bg] of pairs) {
    const ratio = contrastRatio(fg, bg);
    if (ratio < MIN_CONTRAST) {
      out.push(
        `${label} är svår att läsa (kontrast ${ratio.toFixed(1).replace(".", ",")}:1, bör vara minst 4,5:1).`,
      );
    }
  }
  theme.hero.banners.forEach((b, i) => {
    for (const lang of ["sv", "en"] as const) {
      if (accentMissing(b.headline[lang], b.accentWord[lang])) {
        out.push(`Banner ${i + 1}: ordet "${b.accentWord[lang]}" står inte i rubriken (${lang}).`);
      }
    }
  });
  for (const lang of ["sv", "en"] as const) {
    if (accentMissing(theme.attract.headline[lang], theme.attract.accentWord[lang])) {
      out.push(
        `Vilobilden: ordet "${theme.attract.accentWord[lang]}" står inte i rubriken (${lang}).`,
      );
    }
  }
  return out;
}

/** Titlarnas id i bannrarna (för kontrollen att de finns och för bilderna). */
export function packTitleIds(theme: ScreenTheme): string[] {
  return [...new Set(theme.hero.banners.flatMap((b) => b.packs))];
}

// ---------------------------------------------------------------------------
// Färger i webbläsaren
// ---------------------------------------------------------------------------

/** "#AARRGGBB" → CSS rgba(). */
export function cssColor(color: string, alphaScale = 1): string {
  const [r, g, b] = rgbOf(color);
  const a = (parseInt(color.slice(1, 3), 16) / 255) * alphaScale;
  return `rgba(${r}, ${g}, ${b}, ${Math.round(a * 1000) / 1000})`;
}

/** "#AARRGGBB" → "#rrggbb" för <input type="color">. */
export function rgbHex(color: string): string {
  return `#${color.slice(3, 9).toLowerCase()}`;
}

/** Alfan 0–255 ur "#AARRGGBB". */
export function alphaOf(color: string): number {
  return parseInt(color.slice(1, 3), 16);
}

/** "#rrggbb" och alfa 0–255 → "#AARRGGBB". */
export function toArgb(rgb: string, alpha = 255): string {
  const a = Math.max(0, Math.min(255, Math.round(alpha)))
    .toString(16)
    .padStart(2, "0");
  return `#${a}${rgb.replace("#", "").slice(0, 6)}`.toUpperCase();
}

/** Är texten en giltig "#AARRGGBB" eller "#RRGGBB" (då helt täckande)? Normaliserad, annars null. */
export function normalizeColorText(raw: string): string | null {
  const v = raw.trim().toUpperCase();
  if (/^#[0-9A-F]{8}$/.test(v)) return v;
  if (/^#[0-9A-F]{6}$/.test(v)) return `#FF${v.slice(1)}`;
  return null;
}

// ---------------------------------------------------------------------------
// Temat i automatens config
// ---------------------------------------------------------------------------

export interface ThemeImage {
  readonly url: string;
  readonly sha256: string;
  readonly contentType: string;
}

/** Temat som automaten får (configens `theme`). */
export interface ConfigTheme {
  readonly themeId: string;
  readonly themeUpdatedAt: string;
  readonly colors: ScreenTheme["colors"];
  readonly radii: ScreenTheme["radii"];
  readonly tagline: Localized;
  readonly hero: Omit<ScreenTheme["hero"], "banners"> & {
    readonly banners: ReadonlyArray<
      Omit<HeroBanner, "packs"> & { readonly packs: readonly string[] }
    >;
  };
  readonly attract: ScreenTheme["attract"];
  /** Bilderna i bannrarna med sha256, så att automaten kan spara dem och se om de ändrats. */
  readonly images: readonly ThemeImage[];
}

/**
 * Temat för automaten: varje pack (titel) blir adressen till titelns uppladdade bild.
 * Titlar utan bild hoppas över (bannern får då automatens egna pack i lager).
 */
export function resolveConfigTheme(
  theme: ScreenTheme,
  meta: { themeId: string; updatedAt: string; images: ReadonlyMap<string, ThemeImage> },
): ConfigTheme {
  const used = new Map<string, ThemeImage>();
  const banners = theme.hero.banners.map((b) => {
    const packs: string[] = [];
    for (const titleId of b.packs) {
      const img = meta.images.get(titleId);
      if (!img) continue;
      used.set(img.url, img);
      packs.push(img.url);
    }
    return { ...b, packs };
  });
  return {
    themeId: meta.themeId,
    themeUpdatedAt: meta.updatedAt,
    colors: theme.colors,
    radii: theme.radii,
    tagline: theme.tagline,
    hero: { ...theme.hero, banners },
    attract: theme.attract,
    images: [...used.values()].sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0)),
  };
}
