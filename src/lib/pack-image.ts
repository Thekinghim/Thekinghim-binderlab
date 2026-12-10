/**
 * Packbilder (V2): titel → bild i public/packs/. Ingen träff = en neutral platta med initialer i
 * samma format (PackImage), så att rutnäten inte hoppar; titeln står alltid bredvid.
 *
 * Regeln är att aldrig visa FEL bild: hellre plattan än en gissning. Därför, i ordning:
 *   1. Ett uttryckligt register över titlarnas namn (TITLE_KEYS, normaliserade): varje aktiv
 *      titel står där med sin bild.
 *   2. Regler som känner till slaget av vara. En titel med bundle/box/display/tin/ETB får
 *      aldrig packbilden för sin serie, och PSA-slabbar och tillbehör (sleeves, toploaders,
 *      slab guard) bara sin egen bild. Volymer (Gem pack vol N, 151C Journey/Surprise/
 *      Gathering/Hope) måste stämma exakt. Språket måste stämma: en kinesisk eller japansk
 *      titel får aldrig den engelska packbilden.
 *   3. Annars null (plattan). En aktiv titel utan bild blir en punkt i Att göra för ägaren
 *      ("Titeln X saknar bild", titlesWithoutImage).
 *
 * Bilderna är riktiga produktbilder (officiella bilder eller butikernas produktfoton), aldrig
 * egna renderingar; undantaget är våra egna produkter (Mystery Pack, Random EX-kort,
 * PSA-slabbarna med riktiga etiketter), vars bilder är de officiella. De är 240 px höga (2×
 * största visade storlek, xl 120 px), beskurna till varan och med genomskinlig bakgrund där
 * källan hade en. Lådor och tillbehör är bredare än ett pack (högst ungefär kvadratiska).
 */

/** Nycklarna som har en bild i public/packs/<nyckel>.webp, med bildens mått (px). */
export const PACK_IMAGES = {
  "151-jp": [118, 240],
  "151-mini-tin": [154, 240],
  "151c-gathering-box-cn": [134, 240],
  "151c-gathering-cn": [121, 240],
  "151c-hope-box-cn": [129, 240],
  "151c-journey-box-cn": [131, 240],
  "151c-journey-cn": [129, 240],
  "151c-surprise-box-cn": [135, 240],
  "151c-surprise-cn": [128, 240],
  "30th-celebration-bundle": [163, 240],
  "30th-celebration-jp": [120, 240],
  "30th-celebration": [131, 240],
  "ascended-heroes-bundle": [163, 240],
  "ascended-heroes": [131, 240],
  "black-bolt": [131, 240],
  "chaos-rising": [132, 240],
  "cosmic-eclipse": [131, 240],
  "delta-reign": [132, 240],
  "destined-rivals-bundle": [179, 240],
  "destined-rivals": [131, 240],
  "evolving-skies": [132, 240],
  "fusion-strike": [131, 240],
  "gem-pack-vol1-box-cn": [132, 240],
  "gem-pack-vol2-cn": [127, 240],
  "gem-pack-vol3-box-cn": [139, 240],
  "gem-pack-vol3-cn": [129, 240],
  "gem-pack-vol4-box-cn": [136, 240],
  "gem-pack-vol5-box-cn": [138, 240],
  "gem-pack-vol6-box-cn": [142, 240],
  "gem-pack-vol7-box-cn": [140, 240],
  "gem-pack-vol7-cn": [128, 240],
  "journey-together": [132, 240],
  "lorcana-into-the-inklands": [139, 240],
  "lost-origin": [134, 240],
  "mega-dream-ex-box-jp": [93, 240],
  "mega-dream-ex-jp": [130, 240],
  "mega-evolution": [131, 240],
  "mega-inferno-jp": [119, 240],
  "mega-storm-emeralda-jp": [119, 240],
  "mystery-pack-premium": [129, 240],
  "mystery-pack": [129, 240],
  "obsidian-flames": [131, 240],
  "op01-romance-dawn": [147, 240],
  "op13-en": [145, 240],
  "op13-jp": [119, 240],
  "paldea-evolved": [131, 240],
  "paldean-fates": [131, 240],
  "paradox-rift": [136, 240],
  "perfect-order": [132, 240],
  "phantasmal-flames": [132, 240],
  "pitch-black": [133, 240],
  "prismatic-evolutions-bundle": [179, 240],
  "prismatic-evolutions": [131, 240],
  "psa-piplup-10-jp": [147, 240],
  "psa-piplup-9-jp": [147, 240],
  "psa-psyduck-10-jp": [147, 240],
  "psa-psyduck-9-jp": [147, 240],
  "random-ex": [233, 240],
  "roaring-skies": [132, 240],
  "scarlet-violet-151-bundle": [179, 240],
  "scarlet-violet-151": [131, 240],
  "shrouded-fable-bundle": [178, 240],
  "shrouded-fable": [131, 240],
  "surging-sparks": [131, 240],
  "tcg-picks-slab-guard": [197, 240],
  "tcg-picks-sleeves": [205, 240],
  "tcg-picks-toploaders": [178, 240],
  "temporal-forces": [133, 240],
  "terastal-festival": [128, 240],
  "terastal-grand-gathering-cn": [127, 240],
  "twilight-masquerade": [132, 240],
  "white-flare": [131, 240],
  "xy-evolutions": [131, 240],
} as const satisfies Record<string, readonly [number, number]>;

export type PackKey = keyof typeof PACK_IMAGES;

/**
 * Titelns namn normaliserat för jämförelse: NFKC, gemener, utan accenter på latinska
 * bokstäver ("Pokémon" → "pokemon"), mellanslag ihopslagna. Kinesiska och japanska tecken
 * lämnas orörda.
 */
export function normalizeTitleName(title: string | null | undefined): string {
  return (title ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Titlarna i drift (normaliserade namn, se normalizeTitleName) och deras bild. Står en titel
 * här vinner registret över reglerna. Nya titlar: lägg till dem här (och en bild i
 * public/packs) – reglerna nedan är bara skyddsnätet.
 */
const TITLE_KEYS: Readonly<Record<string, PackKey>> = {
  "151 booster bundle": "scarlet-violet-151-bundle",
  "151 mini tin": "151-mini-tin",
  "151c gathering (chinese)": "151c-gathering-cn",
  "151c gathering booster box (chinese)": "151c-gathering-box-cn",
  "151c hope booster box (chinese)": "151c-hope-box-cn",
  "151c journey (chinese)": "151c-journey-cn",
  "151c journey booster box (chinese)": "151c-journey-box-cn",
  "151c surprise (chinese)": "151c-surprise-cn",
  "151c surprise booster box (chinese)": "151c-surprise-box-cn",
  "30th celebration": "30th-celebration",
  "30th celebration booster bundle": "30th-celebration-bundle",
  "30th celebration japanese": "30th-celebration-jp",
  "ascended heroes": "ascended-heroes",
  "ascended heroes booster bundle": "ascended-heroes-bundle",
  "black bolt": "black-bolt",
  "chaos rising": "chaos-rising",
  "cosmic eclipse": "cosmic-eclipse",
  "delta reign": "delta-reign",
  // Stavning i Awish.
  "destin rivals": "destined-rivals",
  "destined rivals booster bundle": "destined-rivals-bundle",
  evolutions: "xy-evolutions",
  "evolving skies": "evolving-skies",
  "fusion strike": "fusion-strike",
  "gem pack vol 1 booster box": "gem-pack-vol1-box-cn",
  "gem pack vol 2": "gem-pack-vol2-cn",
  "gem pack vol 3": "gem-pack-vol3-cn",
  "gem pack vol 3 booster box": "gem-pack-vol3-box-cn",
  "gem pack vol 4 booster box": "gem-pack-vol4-box-cn",
  "gem pack vol 5 booster box": "gem-pack-vol5-box-cn",
  "gem pack vol 6 booster box": "gem-pack-vol6-box-cn",
  "gem pack vol 7": "gem-pack-vol7-cn",
  "gem pack vol 7 booster box": "gem-pack-vol7-box-cn",
  "lost origin booster": "lost-origin",
  "mega dream ex": "mega-dream-ex-jp",
  "mega dream ex booster box (japansk)": "mega-dream-ex-box-jp",
  "mega evolution": "mega-evolution",
  "mega inferno japanese": "mega-inferno-jp",
  "mega storm emeralda (japansk)": "mega-storm-emeralda-jp",
  "mystery pack": "mystery-pack",
  "mystery pack premium": "mystery-pack-premium",
  "one piece op 13": "op13-en",
  "op 13 japanese": "op13-jp",
  "paldea evolved": "paldea-evolved",
  "paldean fates": "paldean-fates",
  "perfect order": "perfect-order",
  "phantasmal flames": "phantasmal-flames",
  "piplup art rare psa 10 (jp)": "psa-piplup-10-jp",
  "piplup art rare psa 9 (jp)": "psa-piplup-9-jp",
  "pitch black": "pitch-black",
  "pokemon 151": "scarlet-violet-151",
  "prismatic evolution": "prismatic-evolutions",
  "prismatic evolutions booster bundle": "prismatic-evolutions-bundle",
  "psyduck art rare psa 10 (jp)": "psa-psyduck-10-jp",
  "psyduck art rare psa 9 (jp)": "psa-psyduck-9-jp",
  "random ex-kort": "random-ex",
  "roaring skies": "roaring-skies",
  "scarlet & violet 151": "scarlet-violet-151",
  "scarlet & violet 151 (jp)": "151-jp",
  "shrouded fable": "shrouded-fable",
  "shrouded fable booster bundle": "shrouded-fable-bundle",
  "surging sparks": "surging-sparks",
  "sv terastal grand gathering (ch)": "terastal-grand-gathering-cn",
  "tcg picks card sleeves 100 st": "tcg-picks-sleeves",
  "tcg picks premium slab guard": "tcg-picks-slab-guard",
  "tcg picks toploaders": "tcg-picks-toploaders",
  // Stavning i Awish.
  "white flair": "white-flare",
};

/**
 * Titlar som inte är varor (Awish-raden "goods" för 1 kr- och gratisrader, testtitlar): de
 * behöver ingen bild och blir ingen punkt i Att göra.
 */
const PLACEHOLDER_TITLES: ReadonlySet<string> = new Set(["goods", "test"]);

type Lang = "en" | "jp" | "cn";

/** Språket titeln anger, eller null när den inte säger något. */
function langOf(t: string): Lang | null {
  if (/\b(jp|jpn|jap\w*|japansk\w*)\b|日本|日版/.test(t)) return "jp";
  if (/\b(cn|ch|chi|chinese|kines\w*|simplified|traditional)\b|中文|简体|繁體|繁体/.test(t))
    return "cn";
  if (/\b(en|eng|english|engelsk\w*)\b/.test(t)) return "en";
  return null;
}

/**
 * En regel för ett enskilt pack: `lang` är packets språk och `implicit` att regeln också
 * gäller titlar som inte anger något språk (seriens vanliga utgåva hos oss).
 */
interface PackRule {
  readonly re: RegExp;
  readonly key: PackKey;
  readonly lang: Lang;
  readonly implicit: boolean;
}

const en = (re: RegExp, key: PackKey): PackRule => ({ re, key, lang: "en", implicit: true });
/** Serier som bara finns på japanska (titeln behöver inte säga "JP"). */
const jpOnly = (re: RegExp, key: PackKey): PackRule => ({ re, key, lang: "jp", implicit: true });
/** Den japanska utgåvan av en serie som också finns på engelska: titeln måste säga JP. */
const jp = (re: RegExp, key: PackKey): PackRule => ({ re, key, lang: "jp", implicit: false });

/** Enskilda pack. Ordningen spelar roll: första träffen vinner. */
const PACK_RULES: readonly PackRule[] = [
  jp(/\b151\b|ポケモンカード151/, "151-jp"),
  en(/\b151\b/, "scarlet-violet-151"),
  jp(/\b30th\b/, "30th-celebration-jp"),
  en(/\b30th\b/, "30th-celebration"),
  jp(/\bop[\s-]?13\b/, "op13-jp"),
  en(/\bop[\s-]?13\b/, "op13-en"),
  // Den förenklat kinesiska utgåvan av Terastal Festival heter "Terastal Grand Gathering".
  {
    re: /terastal\s*(grand\s*)?gathering|太晶盛聚/,
    key: "terastal-grand-gathering-cn",
    lang: "cn",
    implicit: true,
  },
  jpOnly(/terastal\s*festival/, "terastal-festival"),
  jpOnly(/mega\s*dream/, "mega-dream-ex-jp"),
  jpOnly(/emeralda|storm\s*emerald/, "mega-storm-emeralda-jp"),
  jpOnly(/inferno/, "mega-inferno-jp"),
  en(/prismatic/, "prismatic-evolutions"),
  en(/black\s*bolt/, "black-bolt"),
  en(/white\s*fla/, "white-flare"),
  en(/ascended/, "ascended-heroes"),
  // "Destin Rivals" och andra stavningar i Awish.
  en(/destin/, "destined-rivals"),
  en(/phantasmal/, "phantasmal-flames"),
  en(/surging/, "surging-sparks"),
  en(/fusion\s*strike/, "fusion-strike"),
  en(/delta\s*reign/, "delta-reign"),
  en(/perfect\s*order/, "perfect-order"),
  en(/chaos\s*rising/, "chaos-rising"),
  en(/pitch\s*black/, "pitch-black"),
  en(/journey\s*together/, "journey-together"),
  en(/obsidian/, "obsidian-flames"),
  en(/paldea\s*evolved/, "paldea-evolved"),
  en(/paldean\s*fates/, "paldean-fates"),
  en(/paradox/, "paradox-rift"),
  en(/temporal/, "temporal-forces"),
  en(/twilight/, "twilight-masquerade"),
  en(/cosmic\s*eclipse/, "cosmic-eclipse"),
  en(/lost\s*origin/, "lost-origin"),
  en(/shrouded\s*fable/, "shrouded-fable"),
  en(/evolving\s*skies/, "evolving-skies"),
  en(/roaring\s*skies/, "roaring-skies"),
  // Efter Prismatic Evolutions: XY Evolutions.
  en(/\bevolutions\b/, "xy-evolutions"),
  // Efter alla "Mega Evolution …"-serier (Phantasmal Flames, Pitch Black …).
  en(/mega\s*evolution/, "mega-evolution"),
  en(/inklands/, "lorcana-into-the-inklands"),
  en(/romance\s*dawn/, "op01-romance-dawn"),
];

/** Lådor, bundles och tin: bara den exakta varan, aldrig packbilden. */
const CONTAINER_RE =
  /\b(bundle|box|boxes|display|tin|etb|elite\s*trainer|collection|case|blister|kit)\b|ボックス|盒/;

/** Lådor, bundles och tin med egen bild (lådans slag måste stämma). */
const CONTAINER_RULES: ReadonlyArray<readonly [RegExp, RegExp, Lang, PackKey]> = [
  // [serie, slag, språk, nyckel]
  [/\b151\b/, /bundle/, "en", "scarlet-violet-151-bundle"],
  [/\b151\b/, /mini\s*tin/, "en", "151-mini-tin"],
  [/\b30th\b/, /bundle/, "en", "30th-celebration-bundle"],
  [/ascended/, /bundle/, "en", "ascended-heroes-bundle"],
  [/destin/, /bundle/, "en", "destined-rivals-bundle"],
  [/prismatic/, /bundle/, "en", "prismatic-evolutions-bundle"],
  [/shrouded\s*fable/, /bundle/, "en", "shrouded-fable-bundle"],
  [/mega\s*dream/, /\bbox\b/, "jp", "mega-dream-ex-box-jp"],
];

/** 151C (förenklad kinesiska 收集啦151): fyra varianter, var och en med pack och låda. */
const VARIANTS_151C: ReadonlyArray<readonly [RegExp, string]> = [
  [/gathering|聚/, "gathering"],
  [/surprise|惊|驚/, "surprise"],
  [/journey|旅/, "journey"],
  [/hope|望/, "hope"],
];

function key151c(t: string, container: boolean): PackKey | null {
  const found = VARIANTS_151C.filter(([re]) => re.test(t));
  // Ingen eller flera varianter: oklart vilken vara det är.
  if (found.length !== 1) return null;
  const candidate = `151c-${found[0]![1]}${container ? "-box" : ""}-cn`;
  if (container && !/\bbox\b|盒/.test(t)) return null;
  return candidate in PACK_IMAGES ? (candidate as PackKey) : null;
}

function keyGemPack(t: string, container: boolean): PackKey | null {
  const m = /gem\s*pack\s*(?:vol(?:ume)?\.?\s*)?(\d+)\b/.exec(t);
  if (!m) return null;
  if (container && !/\bbox\b|盒/.test(t)) return null;
  const candidate = `gem-pack-vol${Number(m[1])}${container ? "-box" : ""}-cn`;
  return candidate in PACK_IMAGES ? (candidate as PackKey) : null;
}

function keyPsa(t: string): PackKey | null {
  const grade = /\b(?:psa)\s*(10|9)\b/.exec(t)?.[1];
  if (!grade || langOf(t) !== "jp" || !/art\s*rare/.test(t)) return null;
  if (/piplup/.test(t)) return grade === "10" ? "psa-piplup-10-jp" : "psa-piplup-9-jp";
  if (/psyduck/.test(t)) return grade === "10" ? "psa-psyduck-10-jp" : "psa-psyduck-9-jp";
  return null;
}

function keyAccessory(t: string): PackKey | null {
  if (!/tcg\s*picks/.test(t)) return null;
  if (/slab\s*guard/.test(t)) return "tcg-picks-slab-guard";
  if (/toploader/.test(t)) return "tcg-picks-toploaders";
  if (/sleeve/.test(t)) return "tcg-picks-sleeves";
  return null;
}

/** Titelns bildnyckel, eller null när det inte finns någon (säker) bild. */
export function packKey(title: string | null | undefined): PackKey | null {
  const t = normalizeTitleName(title);
  if (!t) return null;
  if (Object.hasOwn(TITLE_KEYS, t)) return TITLE_KEYS[t]!;

  // Graderade kort och tillbehör: bara sin egen bild.
  if (/\b(psa|cgc|bgs|beckett|graded)\b|graderad/.test(t)) return keyPsa(t);
  if (/sleeve|toploader|top\s*loader|slab|card\s*saver|binder|pärm|portfolio|deck\s*box/.test(t))
    return keyAccessory(t);

  // Våra egna produkter.
  if (/mystery/.test(t)) {
    if (/premium/.test(t)) return "mystery-pack-premium";
    // Mystery pack PLUS (och andra varianter) har ingen egen bild ännu.
    if (/\bplus\b|\+|\bdeluxe\b|\bxl\b/.test(t)) return null;
    return /^mystery\s*pack$/.test(t) ? "mystery-pack" : null;
  }
  if (/\brandom\s*ex\b|slumpat\s*ex/.test(t)) return "random-ex";

  const container = CONTAINER_RE.test(t);
  if (/\b151c\b|收集啦/.test(t)) return key151c(t, container);
  if (/gem\s*pack/.test(t)) return keyGemPack(t, container);

  const lang = langOf(t);
  if (container) {
    for (const [serie, kind, ruleLang, key] of CONTAINER_RULES) {
      if (!serie.test(t) || !kind.test(t)) continue;
      return lang === ruleLang || lang === null ? key : null;
    }
    return null;
  }
  for (const rule of PACK_RULES) {
    if (!rule.re.test(t)) continue;
    if (lang === rule.lang || (lang === null && rule.implicit)) return rule.key;
    // Samma serie på ett annat språk kan ha en egen regel längre ner.
  }
  return null;
}

/** Titeln är ingen vara (Awish-raden "goods", testtitlar): ingen bild behövs. */
export function isPlaceholderTitle(title: string | null | undefined): boolean {
  return PLACEHOLDER_TITLES.has(normalizeTitleName(title));
}

/**
 * Aktiva titlar som saknar bild (ingen packKey), utan platshållarna: underlaget för punkten
 * "Titeln X saknar bild" i Att göra. Ordningen behålls.
 */
export function titlesWithoutImage<T extends { readonly name: string }>(titles: readonly T[]): T[] {
  return titles.filter((t) => !isPlaceholderTitle(t.name) && packKey(t.name) === null);
}

/** Bildens adress, eller null. */
export function packImageSrc(title: string | null | undefined): string | null {
  const key = packKey(title);
  return key ? `/packs/${key}.webp` : null;
}

/** Bredd ÷ höjd för bilden (för fasta mått utan hopp). */
export function packAspect(key: PackKey): number {
  const [w, h] = PACK_IMAGES[key];
  return w / h;
}

/** Två bokstäver för plattan utan bild: "Journey Together" → "JT", "Lorcana: Ink" → "LI". */
export function packInitials(title: string | null | undefined): string {
  const words = (title ?? "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return "";
  if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
  return (words[0]![0]! + words[1]![0]!).toUpperCase();
}
