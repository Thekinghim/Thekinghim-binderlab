import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { defaultTheme } from "@/server/kiosk/theme-model";

import { bannerPacks, splitAccent, ThemePreview, type PreviewSlot } from "./theme-preview";

const T1 = "11111111-1111-4111-8111-111111111111";
const T2 = "22222222-2222-4222-8222-222222222222";
const T3 = "33333333-3333-4333-8333-333333333333";

const slot = (over: Partial<PreviewSlot>): PreviewSlot => ({
  code: "A1",
  titleId: T1,
  name: "Testpack Ett",
  priceOre: 6900,
  quantity: 5,
  isPopular: false,
  isNew: false,
  imageSrc: null,
  ...over,
});

const images = new Map([
  [T1, "/automater/tema/bild/a"],
  [T2, "/automater/tema/bild/b"],
  [T3, "/automater/tema/bild/c"],
]);

describe("ThemePreview", () => {
  it("ritar bannrarna med rubrik, det blå ordet och etiketten", () => {
    const html = renderToStaticMarkup(
      <ThemePreview theme={defaultTheme()} lang="sv" slots={[slot({})]} images={images} />,
    );
    for (const id of ["next-hit", "christmas", "tap-to-pay"])
      expect(html).toContain(`data-banner="${id}"`);
    expect(html).toContain("Julklappstips");
    // Det blå ordet i accentText (#4DB2FF).
    expect(html).toMatch(/<span style="color:rgba\(77, 178, 255, 1\)">hit<\/span>/);
    expect(html).toContain("Pokémon-kort direkt ur automaten");
  });

  it("engelska texter, ändrad färg och avstängda bannrar", () => {
    const t = defaultTheme();
    t.colors.background = "#FF112233";
    t.hero.banners[0]!.headline.en = "Brand new headline";
    let html = renderToStaticMarkup(
      <ThemePreview theme={t} lang="en" slots={[]} images={images} />,
    );
    expect(html).toContain("Brand new headline");
    expect(html).toContain("rgba(17, 34, 51, 1)");
    expect(html).toContain("Inga fack ännu.");
    t.hero.enabled = false;
    html = renderToStaticMarkup(<ThemePreview theme={t} lang="en" slots={[]} images={images} />);
    expect(html).not.toContain("data-banner=");
  });

  it("facken: pris, Få kvar och Slut", () => {
    const html = renderToStaticMarkup(
      <ThemePreview
        theme={defaultTheme()}
        lang="sv"
        slots={[
          slot({ code: "A1", quantity: 2, name: "Få kvar-pack" }),
          slot({ code: "A2", quantity: 0, name: "Slutpack", titleId: T2 }),
        ]}
        images={images}
      />,
    );
    expect(html).toContain("Bara 2 kvar");
    expect(html).toContain("Slut");
    expect(html).toContain("69");
  });

  it("vilobilden med knappen", () => {
    const html = renderToStaticMarkup(
      <ThemePreview theme={defaultTheme()} lang="sv" slots={[]} images={images} attract />,
    );
    expect(html).toContain("Tryck för att handla");
    expect(html).toContain('data-testid="tp-attract"');
    expect(html).not.toContain("data-banner=");
  });

  it("visar bara uppladdade bilder (inga bilder ur public/packs)", () => {
    const html = renderToStaticMarkup(
      <ThemePreview
        theme={defaultTheme()}
        lang="sv"
        slots={[slot({ imageSrc: "/automater/tema/bild/a" })]}
        images={images}
      />,
    );
    expect(html).not.toContain("/packs/");
    expect(html).toContain("/automater/tema/bild/a");
  });
});

describe("bannerPacks (som HeroSettings.forStock i appen)", () => {
  const slots = [
    slot({ code: "A1", titleId: T1 }),
    slot({ code: "A2", titleId: T2 }),
    slot({ code: "A3", titleId: T3, quantity: 0 }),
  ];
  it("behåller pack i lager, i bannerns ordning", () => {
    expect(bannerPacks({ packs: [T2, T1] }, slots, images)).toEqual([
      "/automater/tema/bild/b",
      "/automater/tema/bild/a",
    ]);
  });
  it("pack som inte finns i lager tas bort; utan kvar blir det de första i lager", () => {
    expect(bannerPacks({ packs: [T3] }, slots, images)).toEqual([
      "/automater/tema/bild/a",
      "/automater/tema/bild/b",
    ]);
    expect(bannerPacks({ packs: [] }, [], images)).toEqual([]);
  });
});

describe("splitAccent", () => {
  it("första förekomsten, oavsett skiftläge", () => {
    expect(splitAccent("Nästa hit väntar här.", "HIT")).toEqual(["Nästa ", "hit", " väntar här."]);
    expect(splitAccent("Rubrik", "saknas")).toEqual(["Rubrik", "", ""]);
    expect(splitAccent("Rubrik", " ")).toEqual(["Rubrik", "", ""]);
  });
});
