/**
 * Automatisk titel för Vndys varor (./match.ts): Vndys riktiga varunamn mot titlarnas namn.
 * Tydliga namn kopplas, flera pack och tillbehör aldrig, tvetydiga ("151") inte, och japanska
 * varor bara till japanska titlar.
 */

import { describe, expect, it } from "vitest";

import {
  levenshtein,
  matchVndyProductName,
  nearByWords,
  vndyNameKey,
  type VndyTitleCandidate,
} from "./match";

const TITLE_NAMES = [
  "30th Celebration",
  "Ascended Heroes",
  "Delta Reign",
  "Destin Rivals",
  "Paldean Fates",
  "Prismatic Evolution",
  "Surging Sparks",
  "Scarlet & Violet 151",
  "Pokémon 151",
  "30th celebration Japanese",
  "Mega Storm Emeralda (Japansk)",
  "Op 13 Japanese",
  "One Piece OP 13",
];

const TITLES: VndyTitleCandidate[] = TITLE_NAMES.map((name) => ({ titleId: name, names: [name] }));

const match = (name: string, titles = TITLES) => matchVndyProductName(name, titles);

describe("vndyNameKey", () => {
  it("tar bort förpackningen för ett pack och läser språket", () => {
    expect(vndyNameKey("Paldean Fates Booster Pack")).toMatchObject({
      key: "paldean fates",
      lang: "",
      multi: false,
    });
    expect(vndyNameKey("Destined Rival Sleeved Bosster").key).toBe("destined rival");
    expect(vndyNameKey("Chaos Rising Sleeved Blister").key).toBe("chaos rising");
    expect(vndyNameKey("Chaos Rising Checklane Blister").key).toBe("chaos rising");
    expect(vndyNameKey("Delta Reign Boosterpack").key).toBe("delta reign");
    expect(vndyNameKey("Storm Emerald Booster Japanska")).toMatchObject({
      key: "storm emerald",
      lang: "jp",
    });
    expect(vndyNameKey("Mega Storm Emeralda (Japansk)")).toMatchObject({
      key: "mega storm emeralda",
      lang: "jp",
    });
    expect(vndyNameKey("One piece 13 JP")).toMatchObject({ key: "one piece 13", lang: "jp" });
    expect(vndyNameKey("Pokémon 151").key).toBe("pokemon 151");
    expect(vndyNameKey("Scarlet & Violet 151").key).toBe("scarlet violet 151");
    expect(vndyNameKey("  Surging   Sparks\tBOOSTER ").key).toBe("surging sparks");
    expect(vndyNameKey("Kinesisk Gem Pack Booster")).toMatchObject({ lang: "cn" });
  });

  it("flera pack och tillbehör markeras (tas inte bort)", () => {
    for (const name of [
      "Surging Sparks Booster Bundle",
      "Prismatic Evolutions ETB",
      "Paldean Fates Elite Trainer Box",
      "Destined Rivals Mini Tin",
      "Surging Sparks Tin",
      "Surging Sparks Booster Box",
      "Surging Sparks Display",
      "151 Collection",
      "Card Sleeves 100-pack",
      "Toploader 25-pack",
      "Surging Sparks 3-pack Blister",
      "Surging Sparks 3 pack",
      "PSA Slab",
      "Booster Case",
    ]) {
      expect(vndyNameKey(name).multi, name).toBe(true);
    }
    expect(vndyNameKey("Surging Sparks Booster").multi).toBe(false);
    expect(vndyNameKey("151 Booster pack").multi).toBe(false);
    expect(vndyNameKey("30th Celebration Booster").multi).toBe(false);
  });

  it("ett namn som bara är förpackningen blir kvar (inget tomt namn)", () => {
    expect(vndyNameKey("Booster").key).toBe("booster");
    expect(vndyNameKey("").key).toBe("");
  });
});

describe("levenshtein", () => {
  it("räknar avståndet och slutar tidigt", () => {
    expect(levenshtein("destined rival", "destin rival")).toBe(2);
    expect(levenshtein("kitten", "sitting")).toBe(3);
    expect(levenshtein("abc", "abc")).toBe(0);
    expect(levenshtein("abcdefgh", "zzzzzzzz", 2)).toBe(3);
  });
});

describe("matchVndyProductName: Vndys katalog mot titlarna", () => {
  const expected: [string, string | null][] = [
    ["30th Celebration Booster", "30th Celebration"],
    ["Ascended Heroes Booster Pack", "Ascended Heroes"],
    ["Delta Reign Boosterpack", "Delta Reign"],
    ["Destined Rival Booster", "Destin Rivals"],
    ["Destined Rival Sleeved Bosster", "Destin Rivals"],
    ["Paldean Fates Booster Pack", "Paldean Fates"],
    ["Prismatic Evolutions Booster Pack", "Prismatic Evolution"],
    ["Surging Sparks Booster", "Surging Sparks"],
    // Tvetydigt: "Scarlet & Violet 151" och "Pokémon 151" (och för kort för stavfel).
    ["151 Booster", null],
    ["151 Booster pack", null],
    // Japanska: bara japanska titlar, och "30th" är inte "30th celebration".
    ["30th Japanska Booster", null],
    ["Storm Emerald Booster Japanska", null],
    ["One piece 13 JP", null],
    ["Chaos Rising Sleeved Blister", null],
    // Flera pack och tillbehör kopplas aldrig till ett pack.
    ["Surging Sparks Booster Bundle", null],
    ["Prismatic Evolutions ETB", null],
    ["Paldean Fates Mini Tin", null],
    ["Destined Rival Elite Trainer Box", null],
    ["Surging Sparks Booster Box", null],
    ["Card Sleeves 100-pack", null],
    ["Toploader 25-pack", null],
    // Dryck och annat som inte är kort.
    ["Coca-Cola 33cl", null],
    ["Läsk", null],
  ];

  it.each(expected)("%s → %s", (product, title) => {
    expect(match(product)).toBe(title);
  });

  it("samma svar oavsett titlarnas ordning", () => {
    const reversed = [...TITLES].reverse();
    for (const [product, title] of expected) expect(match(product, reversed)).toBe(title);
  });

  it("språket måste stämma åt båda hållen", () => {
    // Japansk vara, bara en icke-japansk titel: ingen.
    expect(match("Surging Sparks Booster JP")).toBeNull();
    // Japansk vara och japansk titel: kopplas.
    expect(match("30th Celebration Japanska Booster")).toBe("30th celebration Japanese");
    expect(match("30th Celebration Booster (Japan)")).toBe("30th celebration Japanese");
    // Icke-japansk vara: aldrig den japanska titeln.
    expect(match("30th Celebration Booster")).toBe("30th Celebration");
    expect(match("Op 13 Booster")).toBeNull();
    expect(match("OP 13 JP Booster")).toBe("Op 13 Japanese");
    expect(match("Mega Storm Emeralda Booster Japansk")).toBe("Mega Storm Emeralda (Japansk)");
    expect(match("Mega Storm Emeralda Booster")).toBeNull();
  });

  it("alias räknas som titelns namn", () => {
    const titles: VndyTitleCandidate[] = [
      ...TITLES.filter((t) => t.titleId !== "Pokémon 151"),
      { titleId: "Pokémon 151", names: ["Pokémon 151", "151"] },
    ];
    expect(match("151 Booster", titles)).toBe("Pokémon 151");
    expect(match("151 Booster pack", titles)).toBe("Pokémon 151");
  });

  it("samma namn går före stavfel; två titlar med samma namn blir ingen", () => {
    const titles: VndyTitleCandidate[] = [
      { titleId: "a", names: ["Prismatic Evolution"] },
      { titleId: "b", names: ["Prismatic Evolutions"] },
    ];
    // Båda är samma namn utan plural-s, men bara "b" är exakt samma nyckel.
    expect(match("Prismatic Evolutions Booster", titles)).toBe("b");
    expect(match("Prismatic Evolution Booster", titles)).toBe("a");
    expect(
      match("Prismatic Evolution Booster", [
        { titleId: "a", names: ["Prismatic Evolution"] },
        { titleId: "c", names: ["prismatic evolution (booster)"] },
      ]),
    ).toBeNull();
  });

  it("stavfel: två stavfel som passar olika titlar blir ingen", () => {
    const titles: VndyTitleCandidate[] = [
      { titleId: "a", names: ["Stellar Crown"] },
      { titleId: "b", names: ["Stellar Crows"] },
    ];
    expect(match("Stellar Crowd Booster", titles)).toBeNull();
  });

  it("stavfel kräver samma tal och minst åtta tecken", () => {
    const titles: VndyTitleCandidate[] = [{ titleId: "op12", names: ["One Piece OP 12"] }];
    expect(match("One Piece OP 13 Booster", titles)).toBeNull();
    expect(match("One Piece OP 12 Boostr", titles)).toBeNull(); // "boostr" är inte förpackning
    expect(match("One Pice OP 12 Booster", titles)).toBe("op12");
    expect(match("Tesl Booster", [{ titleId: "t", names: ["Test"] }])).toBeNull();
  });

  it("en titel som själv är flera pack används inte för ett pack", () => {
    const titles: VndyTitleCandidate[] = [
      { titleId: "etb", names: ["Surging Sparks ETB"] },
      { titleId: "bundle", names: ["Surging Sparks Booster Bundle"] },
    ];
    expect(match("Surging Sparks Booster", titles)).toBeNull();
  });
});

describe("granskningens rättningar", () => {
  it("två språk i namnet ger ingen titel", () => {
    const titles: VndyTitleCandidate[] = [
      { titleId: "en", names: ["Surging Sparks"] },
      { titleId: "jp", names: ["Surging Sparks Japanese"] },
      { titleId: "cn", names: ["Surging Sparks Chinese"] },
    ];
    expect(vndyNameKey("Surging Sparks Booster Japanska Chinese").langConflict).toBe(true);
    expect(match("Surging Sparks Booster Japanska Chinese", titles)).toBeNull();
    expect(match("Surging Sparks Booster Japanese Chinese", titles)).toBeNull();
    expect(match("Surging Sparks Booster Japanska", titles)).toBe("jp");
    expect(match("Surging Sparks Booster Kinesisk", titles)).toBe("cn");
    // Samma språk två gånger är inget problem.
    expect(match("Surging Sparks JP Booster Japanska", titles)).toBe("jp");
  });

  it("ett extra ord med en bokstav kopplas aldrig (V, X)", () => {
    expect(match("Paldean Fates V Booster")).toBeNull();
    expect(match("Paldean Fates X Booster")).toBeNull();
    const xy: VndyTitleCandidate[] = [{ titleId: "x", names: ["Pokemon X"] }];
    expect(match("Pokemon Y Booster", xy)).toBeNull();
    expect(match("Pokemon X Booster", xy)).toBe("x");
  });

  it("stavfel jämförs ord för ord", () => {
    expect(nearByWords("destined rival", "destin rival")).toBe(true);
    expect(nearByWords("paldean fates v", "paldean fates")).toBe(false);
    expect(nearByWords("pokemon y", "pokemon x")).toBe(false);
    expect(nearByWords("stellar crowd", "stellar crown")).toBe(true);
    // Fel i två ord, tre totalt: för mycket.
    expect(nearByWords("paldaen faets", "paldean fates")).toBe(false);
    // Ett kort ord (under sex tecken) tål ett fel, inte två.
    expect(nearByWords("surging sprak", "surging spark")).toBe(false);
    expect(nearByWords("surging sparc", "surging spark")).toBe(true);
    expect(match("Paldean Gates Booster")).toBe("Paldean Fates");
  });

  it("ordningstal är inte flera pack, men 10st och 3 st är det", () => {
    expect(vndyNameKey("1st Edition Booster").multi).toBe(false);
    expect(vndyNameKey("21st Anniversary Booster").multi).toBe(false);
    expect(vndyNameKey("Booster 10st").multi).toBe(true);
    expect(vndyNameKey("Booster 11st").multi).toBe(true);
    expect(vndyNameKey("Booster 3 st").multi).toBe(true);
    expect(vndyNameKey("Booster 3-st").multi).toBe(true);
    expect(match("1st Edition Booster", [{ titleId: "e", names: ["1st Edition"] }])).toBe("e");
  });

  it("kr och en är vanliga ord, inte språk", () => {
    expect(vndyNameKey("Surging Sparks 59 kr")).toMatchObject({
      lang: "",
      key: "surging sparks 59 kr",
    });
    expect(vndyNameKey("En Surging Sparks").lang).toBe("");
    expect(match("Surging Sparks Booster Kr")).toBeNull();
  });

  it("plural packs och boosterpacks tas inte bort (kan vara flera pack)", () => {
    expect(vndyNameKey("Paldean Fates Packs").key).toBe("paldean fates packs");
    expect(vndyNameKey("Paldean Fates Boosterpacks").key).toBe("paldean fates boosterpacks");
    expect(match("Paldean Fates Packs")).toBeNull();
    expect(match("Paldean Fates Boosterpacks")).toBeNull();
  });

  it("accenter tas bara bort på latinska bokstäver (kana ändras inte)", () => {
    expect(vndyNameKey("Pokémon 151").key).toBe("pokemon 151");
    expect(vndyNameKey("ポケモンカード").key).toBe("ポケモンカード");
    const kana: VndyTitleCandidate[] = [{ titleId: "ho", names: ["ホケモンカード"] }];
    expect(match("ポケモンカード", kana)).toBeNull();
  });

  it("språket i titelns serie gäller när namnet inte har något", () => {
    const titles: VndyTitleCandidate[] = [
      { titleId: "jp", names: ["Terastal Festival"], series: "Japanska" },
    ];
    expect(match("Terastal Festival Booster", titles)).toBeNull();
    expect(match("Terastal Festival Booster JP", titles)).toBe("jp");
    // Språket i namnet går före serien.
    const both: VndyTitleCandidate[] = [
      { titleId: "en", names: ["Terastal Festival"], series: "Scarlet & Violet" },
    ];
    expect(match("Terastal Festival Booster", both)).toBe("en");
  });
});
