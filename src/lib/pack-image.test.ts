import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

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
  ["Mystery pack premium", "mystery-pack-premium"],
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
    ["TCG Picks Sleeves", "tcg-picks-sleeves"],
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
    // Egna produkter utan bild.
    "Mystery pack PLUS",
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
