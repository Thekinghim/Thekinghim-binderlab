import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import sharp from "sharp";
import { describe, expect, it } from "vitest";

import {
  isPlaceholderTitle,
  normalizeTitleName,
  PACK_IMAGES,
  packImageSrc,
  packInitials,
  packKey,
  titlesWithoutImage,
  type PackKey,
} from "./pack-image";

const PACKS_DIR = path.join(process.cwd(), "public", "packs");

/**
 * Alla aktiva titlar i drift (10 dec. 2026) med den bild de ska få. null = ingen bild ännu
 * (se docs/bygglogg.md, "Packbilder för alla titlar"): platshållarna, tedryckerna (Awishs
 * demovaror), Mystery pack PLUS, Palworld och den kinesiska 151 där produkten är oklar.
 */
const ACTIVE_TITLES: ReadonlyArray<readonly [string, PackKey | null]> = [
  ["151 Booster Bundle", "scarlet-violet-151-bundle"],
  ["151 Mini Tin", "151-mini-tin"],
  ["151C Gathering (Chinese)", "151c-gathering-cn"],
  ["151C Gathering Booster Box (Chinese)", "151c-gathering-box-cn"],
  ["151C Hope Booster Box (Chinese)", "151c-hope-box-cn"],
  ["151C Journey (Chinese)", "151c-journey-cn"],
  ["151C Journey Booster Box (Chinese)", "151c-journey-box-cn"],
  ["151C Surprise (Chinese)", "151c-surprise-cn"],
  ["151C Surprise Booster Box (Chinese)", "151c-surprise-box-cn"],
  ["30th Celebration", "30th-celebration"],
  ["30th Celebration Booster Bundle", "30th-celebration-bundle"],
  ["30th celebration Japanese", "30th-celebration-jp"],
  ["Ascended Heroes", "ascended-heroes"],
  ["Ascended Heroes Booster Bundle", "ascended-heroes-bundle"],
  ["Black bolt", "black-bolt"],
  ["Chaos Rising", "chaos-rising"],
  ["Cosmic Eclipse", "cosmic-eclipse"],
  ["Delta Reign", "delta-reign"],
  ["Destin Rivals", "destined-rivals"],
  ["Destined Rivals Booster Bundle", "destined-rivals-bundle"],
  ["Evolutions", "xy-evolutions"],
  ["Evolving Skies", "evolving-skies"],
  ["Fusion Strike", "fusion-strike"],
  ["Gem pack vol 1 Booster Box", "gem-pack-vol1-box-cn"],
  ["Gem pack vol 2", "gem-pack-vol2-cn"],
  ["Gem pack vol 3", "gem-pack-vol3-cn"],
  ["Gem pack vol 3 Booster Box", "gem-pack-vol3-box-cn"],
  ["Gem pack vol 4 Booster Box", "gem-pack-vol4-box-cn"],
  ["Gem pack vol 5 Booster Box", "gem-pack-vol5-box-cn"],
  ["Gem pack vol 6 Booster Box", "gem-pack-vol6-box-cn"],
  ["Gem pack vol 7", "gem-pack-vol7-cn"],
  ["Gem pack vol 7 Booster Box", "gem-pack-vol7-box-cn"],
  ["goods", null],
  ["LINLEE林里·手打柠檬茶", null],
  ["Lost Origin Booster", "lost-origin"],
  ["Mega Dream ex", "mega-dream-ex-jp"],
  ["Mega Dream ex Booster Box (Japansk)", "mega-dream-ex-box-jp"],
  ["Mega Evolution", "mega-evolution"],
  ["Mega Inferno Japanese", "mega-inferno-jp"],
  ["Mega Storm Emeralda (Japansk)", "mega-storm-emeralda-jp"],
  ["Mystery Pack", "mystery-pack"],
  ["Mystery pack PLUS", null],
  ["Mystery Pack Legend", "mystery-pack-legend"],
  ["Mystery pack premium", "mystery-pack-premium"],
  ["Mystery Pack Ultra", "mystery-pack-ultra"],
  ["Mystery Slab", "mystery-slab"],
  ["Mystery Slab Premium", "mystery-slab-premium"],
  ["One Piece OP 13", "op13-en"],
  ["Op 13 Japanese", "op13-jp"],
  ["Paldea Evolved", "paldea-evolved"],
  ["Paldean Fates", "paldean-fates"],
  ["Palworld", null],
  ["Perfect Order", "perfect-order"],
  ["Phantasmal Flames", "phantasmal-flames"],
  ["Piplup Art Rare PSA 10 (JP)", "psa-piplup-10-jp"],
  ["Piplup Art Rare PSA 9 (JP)", "psa-piplup-9-jp"],
  ["Pitch Black", "pitch-black"],
  ["Pokémon 151", "scarlet-violet-151"],
  ["Prismatic Evolution", "prismatic-evolutions"],
  ["Prismatic Evolutions Booster Bundle", "prismatic-evolutions-bundle"],
  ["Psyduck Art Rare PSA 10 (JP)", "psa-psyduck-10-jp"],
  ["Psyduck Art Rare PSA 9 (JP)", "psa-psyduck-9-jp"],
  ["Random EX-kort", "random-ex"],
  ["Random IR-kort", "random-ir"],
  ["Roaring Skies", "roaring-skies"],
  ["Scarlet & Violet 151", "scarlet-violet-151"],
  ["Scarlet & Violet 151 (CH)", null],
  ["Scarlet & Violet 151 (JP)", "151-jp"],
  ["Shrouded Fable", "shrouded-fable"],
  ["Shrouded Fable Booster Bundle", "shrouded-fable-bundle"],
  ["Surging Sparks", "surging-sparks"],
  ["SV Terastal Grand Gathering (CH)", "terastal-grand-gathering-cn"],
  ["TCG Picks Card Sleeves 100 st", "tcg-picks-sleeves"],
  ["TCG Picks Premium Slab Guard", "tcg-picks-slab-guard"],
  ["TCG Picks Toploaders", "tcg-picks-toploaders"],
  ["test", null],
  ["White Flair", "white-flare"],
  ["丘大叔柠檬茶", null],
  ["喜茶", null],
  ["淡马茶坊", null],
  ["花古香", null],
  ["蜜雪冰城", null],
];

/**
 * Vndy-produkterna som är kopplade till titlarna ovan (namn i Vndy → titel). Ett Vndy-namn får
 * antingen ingen bild eller samma bild som sin titel, aldrig en annan.
 */
const VNDY_PRODUCTS: ReadonlyArray<readonly [string, string]> = [
  ["151 Booster Bundle", "151 Booster Bundle"],
  ["151 Mini Tin", "151 Mini Tin"],
  ["151C Gathering (Chinese)", "151C Gathering (Chinese)"],
  ["151C Gathering Booster Box (Chinese)", "151C Gathering Booster Box (Chinese)"],
  ["151C Hope Booster Box (Chinese)", "151C Hope Booster Box (Chinese)"],
  ["151C Journey (Chinese)", "151C Journey (Chinese)"],
  ["151C Journey Booster Box (Chinese)", "151C Journey Booster Box (Chinese)"],
  ["151C Surprise (Chinese)", "151C Surprise (Chinese)"],
  ["151C Surprise Booster Box (Chinese)", "151C Surprise Booster Box (Chinese)"],
  ["30th Celebration Booster", "30th Celebration"],
  ["30th Celebration Booster Bundle", "30th Celebration Booster Bundle"],
  ["Ascended Heroes Booster Pack", "Ascended Heroes"],
  ["Ascended Heroes Booster Bundle", "Ascended Heroes Booster Bundle"],
  ["Delta Reign Boosterpack", "Delta Reign"],
  ["Destined Rival Booster", "Destin Rivals"],
  ["Destined Rivals Booster Bundle", "Destined Rivals Booster Bundle"],
  ["Gem pack vol 1 Booster Box", "Gem pack vol 1 Booster Box"],
  ["Gem pack vol 2", "Gem pack vol 2"],
  ["Gem pack vol 3", "Gem pack vol 3"],
  ["Gem pack vol 3 Booster Box", "Gem pack vol 3 Booster Box"],
  ["Gem pack vol 4 Booster Box", "Gem pack vol 4 Booster Box"],
  ["Gem pack vol 5 Booster Box", "Gem pack vol 5 Booster Box"],
  ["Gem pack vol 6 Booster Box", "Gem pack vol 6 Booster Box"],
  ["Gem pack vol 7", "Gem pack vol 7"],
  ["Gem pack vol 7 Booster Box", "Gem pack vol 7 Booster Box"],
  ["Lost Origin", "Lost Origin Booster"],
  ["Lost Origin Booster", "Lost Origin Booster"],
  ["Mega Dream Japanska Booster", "Mega Dream ex"],
  ["Mega Dream ex Booster Box (Japansk)", "Mega Dream ex Booster Box (Japansk)"],
  ["Mega Storm Emeralda (Japansk)", "Mega Storm Emeralda (Japansk)"],
  ["Mystery Pack", "Mystery Pack"],
  ["Mystery pack premium", "Mystery pack premium"],
  ["OP-13 (EN)", "One Piece OP 13"],
  ["OP-13 (JP)", "Op 13 Japanese"],
  ["Phantasmal Flames", "Phantasmal Flames"],
  ["Phantasmal Flames Boosterpack", "Phantasmal Flames"],
  ["Piplup Art Rare PSA 10 (JP)", "Piplup Art Rare PSA 10 (JP)"],
  ["Piplup Art Rare PSA 9 (JP)", "Piplup Art Rare PSA 9 (JP)"],
  ["Prismatic Evolutions Booster Pack", "Prismatic Evolution"],
  ["Prismatic Evolutions Booster Bundle", "Prismatic Evolutions Booster Bundle"],
  ["Psyduck Art Rare PSA 10 (JP)", "Psyduck Art Rare PSA 10 (JP)"],
  ["Psyduck Art Rare PSA 9 (JP)", "Psyduck Art Rare PSA 9 (JP)"],
  ["Random EX-kort", "Random EX-kort"],
  ["Random IR-kort", "Random IR-kort"],
  ["151 Booster", "Scarlet & Violet 151"],
  ["Shrouded Fable Booster Bundle", "Shrouded Fable Booster Bundle"],
  ["Surging Sparks Booster", "Surging Sparks"],
  ["TCG Picks Premium Slab Guard", "TCG Picks Premium Slab Guard"],
];

/** Bredd och höjd ur en webp-fil (VP8, VP8L eller VP8X). */
function webpSize(file: string): [number, number] {
  const b = readFileSync(file);
  expect(b.toString("ascii", 0, 4)).toBe("RIFF");
  expect(b.toString("ascii", 8, 12)).toBe("WEBP");
  const chunk = b.toString("ascii", 12, 16);
  if (chunk === "VP8X") return [1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3)];
  if (chunk === "VP8L") {
    const bits = b.readUInt32LE(21);
    return [1 + (bits & 0x3fff), 1 + ((bits >> 14) & 0x3fff)];
  }
  if (chunk === "VP8 ") return [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff];
  throw new Error(`Okänt webp-format i ${file}`);
}

describe("packKey: alla aktiva titlar", () => {
  it.each(ACTIVE_TITLES)("%s → %s", (title, key) => {
    expect(packKey(title)).toBe(key);
  });

  it("bara platshållare och titlar utan säker bild saknar bild", () => {
    const missing = ACTIVE_TITLES.filter(([, k]) => k === null).map(([t]) => t);
    expect(missing.sort()).toEqual(
      [
        "goods",
        "test",
        "Mystery pack PLUS",
        "Palworld",
        "Scarlet & Violet 151 (CH)",
        "LINLEE林里·手打柠檬茶",
        "丘大叔柠檬茶",
        "喜茶",
        "淡马茶坊",
        "花古香",
        "蜜雪冰城",
      ].sort(),
    );
  });
});

describe("packKey: aldrig fel bild", () => {
  it.each([
    // Tidigare fel: fick fel variant, volym eller packbilden för en låda.
    ["151C Journey (Chinese)", "151c-journey-cn"],
    ["Gem pack vol 2", "gem-pack-vol2-cn"],
    ["Gem pack vol 3", "gem-pack-vol3-cn"],
    ["151 Booster Bundle", "scarlet-violet-151-bundle"],
    ["151 Mini Tin", "151-mini-tin"],
    ["30th Celebration Booster Bundle", "30th-celebration-bundle"],
    ["Mega Dream ex Booster Box (Japansk)", "mega-dream-ex-box-jp"],
    ["SV Terastal Grand Gathering (CH)", "terastal-grand-gathering-cn"],
    ["Scarlet & Violet 151 (JP)", "151-jp"],
    ["Random EX-kort", "random-ex"],
    ["Random IR-kort", "random-ir"],
    ["Lost Origin Booster", "lost-origin"],
    // Skyddsnätet (titlar som inte står i registret).
    ["Prismatic Evolutions Booster", "prismatic-evolutions"],
    ["Scarlet & Violet 151 Booster", "scarlet-violet-151"],
    ["151C Surprise (kinesisk)", "151c-surprise-cn"],
    ["151C Hope Booster Box", "151c-hope-box-cn"],
    ["Gem Pack Vol.5 Booster Box (CN)", "gem-pack-vol5-box-cn"],
    ["Terastal Festival ex", "terastal-festival"],
    ["OP13 JP", "op13-jp"],
    ["One Piece OP-13", "op13-en"],
    ["Mystery Pack Premium", "mystery-pack-premium"],
    ["Journey Together", "journey-together"],
    ["Obsidian Flames", "obsidian-flames"],
    ["Paradox Rift", "paradox-rift"],
    ["Temporal Forces", "temporal-forces"],
    ["Twilight Masquerade", "twilight-masquerade"],
    ["Lorcana: Into the Inklands", "lorcana-into-the-inklands"],
    ["One Piece: Romance Dawn", "op01-romance-dawn"],
    ["Mega Evolution Pitch Black", "pitch-black"],
    ["Mega Evolution Phantasmal Flames", "phantasmal-flames"],
    ["XY Evolutions Booster", "xy-evolutions"],
    ["Pokemon 151", "scarlet-violet-151"],
    ["  POKÉMON   151 ", "scarlet-violet-151"],
    ["Piplup Art Rare PSA 10 JP", "psa-piplup-10-jp"],
    ["Piplup Art Rare PSA 10 (Japanese)", "psa-piplup-10-jp"],
    ["Mega Evolution", "mega-evolution"],
    ["Mega Evolutions Booster", "mega-evolution"],
    ["Evolutions (EN)", "xy-evolutions"],
    ["Destined Rivals", "destined-rivals"],
    ["Destined Rivals (ENG) Booster Bundle", "destined-rivals-bundle"],
    ["151 C Journey", "151c-journey-cn"],
    ["151 Journey", "151c-journey-cn"],
    ["151 Surprise Booster Box", "151c-surprise-box-cn"],
    ["Mega Inferno X", "mega-inferno-jp"],
  ] as const)("%s → %s", (title, key) => {
    expect(packKey(title)).toBe(key);
  });

  it.each([
    // Lådor, bundles, tin och ETB utan egen bild får aldrig packbilden.
    "Surging Sparks Booster Box",
    "Prismatic Evolutions Elite Trainer Box",
    "Prismatic Evolutions ETB",
    "Black Bolt Booster Bundle",
    "151 Booster Box",
    "Destined Rivals Display",
    "Paldean Fates Tin",
    "151C Gathering Booster Bundle",
    // Fel språk: aldrig den engelska (eller japanska) bilden.
    "Scarlet & Violet 151 (CH)",
    "Prismatic Evolutions (JP)",
    "Surging Sparks Japanese",
    "Mega Dream ex (EN)",
    "151 Booster Bundle (JP)",
    "Terastal Festival (CH)",
    // Volym eller variant som inte har bild, eller ingen alls.
    "Gem pack vol 8",
    "Gem pack vol 1",
    "Gem pack",
    "151C Hope (Chinese)",
    "151C (Chinese)",
    "151C Journey Surprise",
    // Graderade kort och tillbehör: bara sin egen bild.
    "Charizard PSA 10",
    "Piplup Art Rare PSA 8 (JP)",
    "Piplup Art Rare PSA 10 (EN)",
    "Black Bolt sleeves",
    "Ultra Pro Toploaders",
    "Surging Sparks slab",
    "Prismatic Evolutions Pärm",
    "Pokemon binder",
    "TCG Picks Sleeves",
    "TCG Picks Penny Sleeves",
    "TCG Picks Magnetic Toploader",
    "Piplup Art Rare PSA 9.5 (JP)",
    "Psyduck Art Rare PSA 10 (JP) x2",
    // Plural, hopskrivet och fler slag av behållare: aldrig packbilden.
    "151 Mini Tins",
    "Destined Rivals Booster Bundles",
    "30th Celebration Bundles",
    "Surging Sparks Boosterbox",
    "Prismatic Evolutions Booster Displays",
    "Prismatic Evolutions Cases",
    "Prismatic Evolutions 2-pack",
    "Surging Sparks 3 pack",
    "Prismatic Evolutions Pouch",
    "Surging Sparks Checklane",
    "Mega Inferno X Booster Box",
    // Behållare i behållare: bara den exakta varan.
    "Mega Dream ex Booster Box Case",
    "Destined Rivals Booster Bundle Display",
    "151 Mini Tin Display",
    "Gem pack vol 7 Booster Box Case",
    // Andra språk än engelska, japanska och förenklad kinesiska.
    "Scarlet & Violet 151 Korean",
    "Pokemon 151 (KR)",
    "Pokemon 151 (TC)",
    "Pokemon 151 (SC)",
    "Pokemon 151 CHN",
    "Black Bolt Thai",
    "Prismatic Evolutions Indonesian",
    "Prismatic Evolutions (ID)",
    "Gem pack vol 3 English",
    "Terastal Gathering Traditional Chinese",
    "Mega Dream ex English",
    // Fel serie av ett liknande namn.
    "Paldea Evolutions",
    "Shining Destiny",
    "Destiny Deoxys",
    // Två produkter i samma titel.
    "Black Bolt / White Flare",
    "Black Bolt White Flare Booster Bundle",
    "Prismatic Evolutions & Surging Sparks",
    // Egna produkter utan bild.
    "Mystery pack PLUS",
    "Mystery Pack Premium PLUS",
    "Mystery pack premium+",
    "Mystery pack 151",
    // Okänt.
    "Palworld",
    "Okänd produkt",
    "喜茶",
    "constructor",
    "",
  ])("%s → ingen bild", (title) => {
    expect(packKey(title)).toBeNull();
  });

  it("tomma titlar", () => {
    expect(packKey(null)).toBeNull();
    expect(packKey(undefined)).toBeNull();
    expect(packImageSrc("Okänd")).toBeNull();
    expect(packImageSrc("Black Bolt")).toBe("/packs/black-bolt.webp");
  });
});

describe("packKey: Vndy-namnen", () => {
  it.each(VNDY_PRODUCTS)("%s (titeln %s): ingen bild eller titelns bild", (vndy, title) => {
    const key = packKey(vndy);
    if (key !== null) expect(key).toBe(packKey(title));
  });
});

describe("PACK_IMAGES och public/packs", () => {
  const files = readdirSync(PACKS_DIR).filter((f) => f.endsWith(".webp"));

  it("varje nyckel har en bild, och varje bild en nyckel", () => {
    expect(files.map((f) => f.replace(/\.webp$/, "")).sort()).toEqual(
      Object.keys(PACK_IMAGES).sort(),
    );
    expect(readdirSync(PACKS_DIR).filter((f) => !f.endsWith(".webp"))).toEqual([]);
  });

  it.each(Object.entries(PACK_IMAGES))("%s: måtten stämmer med filen", (key, dims) => {
    const [w, h] = webpSize(path.join(PACKS_DIR, `${key}.webp`));
    expect([w, h]).toEqual([...dims]);
    expect(h).toBe(240);
    // Högst ungefär kvadratisk (PackImage ritar bredare bilder mindre, MAX_FRAME_ASPECT).
    expect(w / h).toBeLessThanOrEqual(1);
  });

  /**
   * Inga hål i varan: en bakgrundsborttagning som läcker in i ett vitt pack (som den japanska
   * 151:an) ger genomskinliga fläckar. Den inre 80 % av bilden får vara genomskinlig till högst
   * 1 % för ett pack och 2 % för lådor, bundles, slabbar och kort (lock och hörn). TCG Picks
   * undantas: plastförpackningen och fönstret är genomskinliga på riktigt.
   */
  it.each(Object.keys(PACK_IMAGES).filter((k) => !k.startsWith("tcg-picks-")))(
    "%s: inga genomskinliga hål i varan",
    async (key) => {
      const { data, info } = await sharp(path.join(PACKS_DIR, `${key}.webp`))
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });
      const { width, height, channels } = info;
      let holes = 0;
      let total = 0;
      for (let y = Math.floor(height * 0.1); y < Math.floor(height * 0.9); y++) {
        for (let x = Math.floor(width * 0.1); x < Math.floor(width * 0.9); x++) {
          total++;
          if (data[(y * width + x) * channels + 3]! < 128) holes++;
        }
      }
      const container = /box|bundle|tin|psa-|random-ex|random-ir/.test(key);
      expect(holes / total).toBeLessThan(container ? 0.02 : 0.01);
    },
  );

  it("varje bild används av minst en regel eller titel", () => {
    // Bilder som ingen aktiv titel har i dag, men som reglerna ger (äldre serier).
    const viaRules = [
      "Journey Together",
      "Lorcana: Into the Inklands",
      "Obsidian Flames",
      "One Piece: Romance Dawn",
      "Paradox Rift",
      "Temporal Forces",
      "Twilight Masquerade",
      "Terastal Festival",
    ];
    const used = new Set(
      [...ACTIVE_TITLES.map(([t]) => t), ...viaRules].map((t) => packKey(t)).filter(Boolean),
    );
    expect(Object.keys(PACK_IMAGES).filter((k) => !used.has(k as PackKey))).toEqual([]);
  });
});

describe("titlar utan bild", () => {
  it("platshållarna räknas inte", () => {
    expect(isPlaceholderTitle("goods")).toBe(true);
    expect(isPlaceholderTitle(" Test ")).toBe(true);
    expect(isPlaceholderTitle("Palworld")).toBe(false);
  });

  it("titlesWithoutImage: aktiva titlar utan bild, i ordning, utan platshållare", () => {
    const titles = ACTIVE_TITLES.map(([name], i) => ({ id: String(i), name }));
    expect(titlesWithoutImage(titles).map((t) => t.name)).toEqual([
      "LINLEE林里·手打柠檬茶",
      "Mystery pack PLUS",
      "Palworld",
      "Scarlet & Violet 151 (CH)",
      "丘大叔柠檬茶",
      "喜茶",
      "淡马茶坊",
      "花古香",
      "蜜雪冰城",
    ]);
    expect(titlesWithoutImage([{ name: "Black Bolt" }, { name: "goods" }])).toEqual([]);
  });

  it("normaliserar namn", () => {
    expect(normalizeTitleName("  Pokémon   151 ")).toBe("pokemon 151");
    expect(normalizeTitleName("ポケモンカード151")).toBe("ポケモンカード151");
  });
});

describe("packInitials", () => {
  it("initialer för plattan utan bild", () => {
    expect(packInitials("Journey Together")).toBe("JT");
    expect(packInitials("Lorcana: Into the Inklands")).toBe("LI");
    expect(packInitials("Okänd")).toBe("OK");
    expect(packInitials("")).toBe("");
  });
});
