"use client";

/**
 * Förhandsvisningen av kundskärmen (9:16) för Tema: samma tillståndsobjekt som redigeraren,
 * ritat som en skalad DOM-kopia av appens skärm: rubrikraden med undertiteln, bannrarna
 * (bläddrar själva med temats tider), två rader med automatens fack (titel, pris, "Få kvar" i
 * gult, "Slut") och vilobilden. Facken visar Binderlabs titel med vår uppladdade bild (via
 * /automater/tema/bild/{id}), annars titelns packbild (public/packs); bara ett fack utan någon
 * bild får en ruta med initialerna. Bannrarnas pack är bara uppladdade bilder (det som skickas).
 *
 * Måtten är appens dp på en stående skärm på 360 × 640 dp; allt skalas till rutans bredd.
 */

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";

import { formatSek } from "@/lib/format";
import { packKey } from "@/lib/pack-image";
import { cssColor, type HeroBanner, type ScreenTheme } from "@/server/kiosk/theme-model";

export const SCREEN_W = 360;
export const SCREEN_H = 640;
/** Få kvar: samma gräns som kundskärmen ("Bara 2 kvar"). */
const LOW = 2;

export type PreviewLang = "sv" | "en";

export interface PreviewSlot {
  readonly code: string;
  readonly titleId: string | null;
  readonly name: string;
  readonly priceOre: number | null;
  readonly quantity: number | null;
  readonly isPopular: boolean;
  readonly isNew: boolean;
  readonly imageSrc: string | null;
}

const TEXT = {
  sv: {
    popular: "Populär",
    soldOut: "Slut",
    few: (n: number) => `Bara ${n} kvar`,
    cart: "Varukorg",
    sim: "SIMULATOR",
  },
  en: {
    popular: "Popular",
    soldOut: "Sold out",
    few: (n: number) => `Only ${n} left`,
    cart: "Cart",
    sim: "SIMULATOR",
  },
} as const;

/** Bannerns pack som i appen (HeroSettings.forStock): bara pack i lager, annars de första i lager. */
export function bannerPacks(
  banner: Pick<HeroBanner, "packs">,
  slots: readonly PreviewSlot[],
  images: ReadonlyMap<string, string>,
): string[] {
  const stocked: string[] = [];
  for (const s of slots) {
    if (!s.titleId || (s.quantity ?? 0) <= 0 || (s.priceOre ?? 0) <= 0) continue;
    const src = images.get(s.titleId) ?? s.imageSrc;
    if (src && !stocked.includes(src)) stocked.push(src);
  }
  const kept = banner.packs
    .map((t) => images.get(t))
    .filter((s): s is string => !!s && stocked.includes(s));
  return kept.length > 0 ? kept.slice(0, 3) : stocked.slice(0, 3);
}

/** Rubriken med det blå ordet (första förekomsten, utan hänsyn till skiftläge). */
export function splitAccent(headline: string, word: string): [string, string, string] {
  const w = word.trim();
  if (!w) return [headline, "", ""];
  const i = headline.toLowerCase().indexOf(w.toLowerCase());
  if (i < 0) return [headline, "", ""];
  return [headline.slice(0, i), headline.slice(i, i + w.length), headline.slice(i + w.length)];
}

function Accented({ text, word, color }: { text: string; word: string; color: string }) {
  const [a, b, c] = splitAccent(text, word);
  return (
    <>
      {a}
      {b ? <span style={{ color }}>{b}</span> : null}
      {c}
    </>
  );
}

function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join("");
}

/** Fackets bild: vår uppladdade bild, annars titelns packbild, annars ingen. */
export function slotImage(slot: Pick<PreviewSlot, "imageSrc" | "titleId" | "name">): string | null {
  if (slot.imageSrc) return slot.imageSrc;
  if (!slot.titleId) return null;
  const key = packKey(slot.name);
  return key ? `/packs/${key}.webp` : null;
}

function PackImage({
  src,
  name,
  theme,
  style,
}: {
  src: string | null;
  name: string;
  theme: ScreenTheme;
  style?: CSSProperties;
}) {
  const c = theme.colors;
  if (src) {
    // eslint-disable-next-line @next/next/no-img-element -- egen bildväg, samma ursprung, ingen optimering
    return <img src={src} alt="" className="tp-pack" style={style} />;
  }
  return (
    <span
      className="tp-pack tp-pack-empty"
      style={{
        ...style,
        background: cssColor(c.surfaceRaised),
        color: cssColor(c.textFaint),
        borderColor: cssColor(c.border),
      }}
      aria-hidden="true"
    >
      {initials(name)}
    </span>
  );
}

function Banner({
  banner,
  theme,
  lang,
  packs,
}: {
  banner: HeroBanner;
  theme: ScreenTheme;
  lang: PreviewLang;
  packs: string[];
}) {
  const c = theme.colors;
  const stops = banner.gradient.map((g) => cssColor(g)).join(", ");
  return (
    <div
      className={`tp-banner tp-decor-${banner.decor.toLowerCase()}`}
      style={{ background: `linear-gradient(135deg, ${stops})`, borderRadius: theme.radii.hero }}
      data-banner={banner.id}
    >
      <div className="tp-banner-text">
        {banner.label[lang] ? (
          <span
            className="tp-pill"
            style={{
              background: cssColor(c.accent),
              color: cssColor(c.onAccent),
              borderRadius: theme.radii.badge,
            }}
          >
            {banner.label[lang]}
          </span>
        ) : null}
        <p className="tp-headline" style={{ color: cssColor(c.text) }}>
          <Accented
            text={banner.headline[lang]}
            word={banner.accentWord[lang]}
            color={cssColor(c.accentText)}
          />
        </p>
        <p className="tp-subline" style={{ color: cssColor(c.textMuted) }}>
          {banner.subline[lang]}
        </p>
      </div>
      <div className="tp-fan" aria-hidden="true">
        {packs.map((src, i) => (
          // eslint-disable-next-line @next/next/no-img-element -- egen bildväg, samma ursprung
          <img key={`${src}-${i}`} src={src} alt="" className={`tp-fan-${i}`} />
        ))}
      </div>
    </div>
  );
}

function Tile({ slot, theme, lang }: { slot: PreviewSlot; theme: ScreenTheme; lang: PreviewLang }) {
  const c = theme.colors;
  const t = TEXT[lang];
  const q = slot.quantity ?? 0;
  const soldOut = q <= 0 || !slot.priceOre;
  const glow = cssColor(c.spotlight, theme.colors.spotlightAlpha);
  return (
    <div
      className="tp-tile"
      style={{
        background: cssColor(c.surface),
        borderColor: cssColor(c.border),
        borderRadius: theme.radii.tile,
        opacity: soldOut ? 0.6 : 1,
      }}
    >
      <div
        className="tp-tile-img"
        style={{ background: `radial-gradient(circle at 50% 55%, ${glow}, transparent 65%)` }}
      >
        <PackImage src={slotImage(slot)} name={slot.name} theme={theme} />
        {slot.isPopular && !soldOut ? (
          <span
            className="tp-badge"
            style={{
              background: cssColor(c.popularBackground),
              color: cssColor(c.onPopular),
              borderRadius: theme.radii.badge,
            }}
          >
            {t.popular}
          </span>
        ) : null}
      </div>
      <p className="tp-tile-name" style={{ color: cssColor(c.text) }}>
        {slot.name}
      </p>
      <div className="tp-tile-row">
        <span className="tp-price" style={{ color: cssColor(soldOut ? c.soldOut : c.text) }}>
          {slot.priceOre ? formatSek(slot.priceOre / 100) : "–"}
        </span>
        {soldOut ? (
          <span className="tp-stock" style={{ color: cssColor(c.soldOut) }}>
            {t.soldOut}
          </span>
        ) : q <= LOW ? (
          <span
            className="tp-stock tp-few"
            style={{
              background: cssColor(c.warning),
              color: cssColor(c.onWarning),
              borderRadius: theme.radii.badge,
            }}
          >
            {t.few(q)}
          </span>
        ) : null}
      </div>
    </div>
  );
}

function Attract({
  theme,
  lang,
  packs,
}: {
  theme: ScreenTheme;
  lang: PreviewLang;
  packs: string[];
}) {
  const c = theme.colors;
  const a = theme.attract;
  return (
    <div
      className="tp-attract"
      style={{ background: cssColor(c.background) }}
      data-testid="tp-attract"
    >
      <div
        className="tp-attract-glow"
        style={{
          background: `radial-gradient(circle at 50% 40%, ${cssColor(c.spotlight, c.spotlightAlpha)}, transparent 60%)`,
        }}
      />
      <div className="tp-fan tp-attract-fan" aria-hidden="true">
        {packs.map((src, i) => (
          // eslint-disable-next-line @next/next/no-img-element -- egen bildväg, samma ursprung
          <img key={`${src}-${i}`} src={src} alt="" className={`tp-fan-${i}`} />
        ))}
      </div>
      <p className="tp-attract-headline" style={{ color: cssColor(c.text) }}>
        <Accented
          text={a.headline[lang]}
          word={a.accentWord[lang]}
          color={cssColor(c.accentText)}
        />
      </p>
      <p className="tp-subline" style={{ color: cssColor(c.textMuted) }}>
        {a.subline[lang]}
      </p>
      <span
        className="tp-cta"
        style={{
          background: `linear-gradient(135deg, ${cssColor(c.accent)}, ${cssColor(c.accentDeep)})`,
          color: cssColor(c.onAccent),
          borderRadius: theme.radii.cta,
        }}
      >
        {a.button[lang]}
      </span>
    </div>
  );
}

/** Skalan som gör 360 dp till rutans bredd. */
function useFitScale(): [RefObject<HTMLDivElement | null>, number] {
  const ref = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(0.8);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => setScale(el.clientWidth > 0 ? el.clientWidth / SCREEN_W : 0.8);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, scale];
}

/** Bannern som visas: bläddrar med temats tid; första bannern i början. */
function useCarousel(count: number, intervalMs: number, running: boolean): number {
  const [index, setIndex] = useState(0);
  useEffect(() => {
    if (!running || count < 2) return;
    const id = window.setInterval(() => setIndex((i) => i + 1), intervalMs);
    return () => window.clearInterval(id);
  }, [count, intervalMs, running]);
  return count > 0 ? index % count : 0;
}

export function ThemePreview({
  theme,
  lang,
  slots,
  images,
  attract = false,
  simulator = false,
}: {
  theme: ScreenTheme;
  lang: PreviewLang;
  slots: readonly PreviewSlot[];
  /** Titel → webbens bildväg (bara uppladdade bilder). */
  images: ReadonlyMap<string, string>;
  /** Visa vilobilden i stället för handelsskärmen. */
  attract?: boolean;
  simulator?: boolean;
}) {
  const [box, scale] = useFitScale();
  const c = theme.colors;
  const hero = theme.hero;
  const banners = hero.enabled ? hero.banners : [];
  const index = useCarousel(banners.length, hero.intervalMs, !attract);
  const heroHeight = Math.min(Math.round(hero.heightFraction * SCREEN_H), hero.maxHeightDp);
  const tiles = slots.slice(0, 6);
  const firstStocked = bannerPacks({ packs: [] }, slots, images);

  return (
    <div className="tp-box" ref={box} style={{ height: SCREEN_H * scale }}>
      <div
        className="tp-screen"
        role="img"
        aria-label={attract ? "Förhandsvisning av vilobilden" : "Förhandsvisning av kundskärmen"}
        style={
          {
            width: SCREEN_W,
            height: SCREEN_H,
            transform: `scale(${scale})`,
            background: cssColor(c.background),
            color: cssColor(c.text),
          } as CSSProperties
        }
      >
        {attract && theme.attract.enabled ? (
          <Attract theme={theme} lang={lang} packs={firstStocked} />
        ) : (
          <>
            {simulator ? (
              <div
                className="tp-sim"
                style={{
                  background: cssColor(c.simulatorBackground),
                  color: cssColor(c.simulatorText),
                }}
              >
                {TEXT[lang].sim}
              </div>
            ) : null}
            <header className="tp-header" style={{ borderColor: cssColor(c.border) }}>
              <span className="tp-logo">
                <span style={{ color: cssColor(c.text) }}>Binder</span>
                <span style={{ color: cssColor(c.logoBlue) }}>lab</span>
              </span>
              <span className="tp-tagline" style={{ color: cssColor(c.textMuted) }}>
                {theme.tagline[lang]}
              </span>
              <span
                className="tp-lang"
                style={{
                  background: cssColor(c.surfaceRaised),
                  color: cssColor(c.text),
                  borderRadius: theme.radii.button,
                }}
              >
                {lang.toUpperCase()}
              </span>
            </header>

            {banners.length > 0 ? (
              <div
                className="tp-hero"
                style={{ height: heroHeight, borderRadius: theme.radii.hero }}
              >
                <div
                  className="tp-hero-track"
                  style={{
                    transform: `translateX(-${index * 100}%)`,
                    transitionDuration: `${hero.transitionMs}ms`,
                  }}
                >
                  {banners.map((b) => (
                    <Banner
                      key={b.id}
                      banner={b}
                      theme={theme}
                      lang={lang}
                      packs={bannerPacks(b, slots, images)}
                    />
                  ))}
                </div>
                {banners.length > 1 ? (
                  <div className="tp-dots" aria-hidden="true">
                    {banners.map((b, i) => (
                      <span
                        key={b.id}
                        style={{
                          background: cssColor(i === index ? c.text : c.textFaint),
                          width: i === index ? 14 : 5,
                        }}
                      />
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="tp-grid">
              {tiles.length === 0 ? (
                <p className="tp-empty" style={{ color: cssColor(c.textFaint) }}>
                  Inga fack ännu.
                </p>
              ) : (
                tiles.map((s) => <Tile key={s.code} slot={s} theme={theme} lang={lang} />)
              )}
            </div>

            <div
              className="tp-dock"
              style={{
                background: cssColor(c.surfaceRaised),
                borderColor: cssColor(c.borderStrong),
                borderRadius: theme.radii.dock,
              }}
            >
              <span style={{ color: cssColor(c.textMuted) }}>{TEXT[lang].cart}</span>
              <span
                className="tp-dock-btn"
                style={{
                  background: `linear-gradient(135deg, ${cssColor(c.accent)}, ${cssColor(c.accentDeep)})`,
                  color: cssColor(c.onAccent),
                  borderRadius: theme.radii.cta,
                }}
              >
                {lang === "sv" ? "Betala" : "Pay"}
              </span>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
