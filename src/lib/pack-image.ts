/**
 * Packbilder (V2): titel → bild i public/packs/. Ingen träff = en neutral platta med initialer i
 * samma format (PackImage), så att rutnäten inte hoppar; titeln står alltid bredvid.
 *
 * Regeln är att aldrig visa FEL bild: hellre plattan än en gissning. Därför, i ordning:
 *   1. Ett uttryckligt register över titlarnas namn (TITLE_KEYS, normaliserade): varje aktiv
 *      titel står där med sin bild.
 *   2. Regler som känner till slaget av vara. En titel med bundle/box/display/tin/ETB (även
 *      i plural och hopskrivet, "Boosterbox") får aldrig packbilden för sin serie, behållare i
 *      behållare ("Booster Box Case") ingen bild, PSA-slabbar bara sin egen bild och tillbehör
 *      bara via registret. Volymer (Gem pack vol N, 151C Journey/Surprise/Gathering/Hope)
 *      måste stämma exakt. Språket måste stämma: en kinesisk, japansk, koreansk (…) titel får
 *      aldrig den engelska packbilden, traditionell kinesiska aldrig den förenklade. En titel
 *      som nämner två serier ("Black Bolt / White Flare") får ingen bild.
 *   3. Annars null (plattan). En aktiv titel utan bild blir en punkt i Att göra för ägaren
 *      ("Titeln X saknar bild", titlesWithoutImage).
 *
 * Bilderna är riktiga produktbilder (officiella bilder eller butikernas produktfoton), aldrig
 * egna renderingar; undantaget är våra egna produkter (Mystery Pack, Random EX-kort, Random IR-kort,
 * PSA-slabbarna med riktiga etiketter), vars bilder är de officiella. De är 240 px höga (2×
 * största visade storlek, xl 120 px), beskurna till varan och med genomskinlig bakgrund där
 * källan hade en. Lådor och tillbehör är bredare än ett pack (högst ungefär kvadratiska).
 */

/** Nycklarna som har en bild i public/packs/<nyckel>.webp, med bildens mått (px). */
export const PACK_IMAGES = {
  "151-jp": [115, 240],
  "151-mini-tin": [154, 240],
  "151c-gathering-box-cn": [134, 240],
  "151c-gathering-cn": [127, 240],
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
  "delta-reign": [140, 240],
  "destined-rivals-bundle": [179, 240],
  "destined-rivals": [135, 240],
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
  "mystery-pack-legend": [129, 240],
  "mystery-pack-premium": [129, 240],
  "mystery-pack-ultra": [129, 240],
  "mystery-pack": [129, 240],
  "mystery-slab-premium": [142, 240],
  "mystery-slab": [142, 240],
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
  "random-ir": [235, 240],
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
  "mystery pack legend": "mystery-pack-legend",
  "mystery pack premium": "mystery-pack-premium",
  "mystery pack ultra": "mystery-pack-ultra",
  "mystery slab": "mystery-slab",
  "mystery slab premium": "mystery-slab-premium",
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
  "random ir-kort": "random-ir",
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

/**
 * Språk: "cn" är förenklad kinesiska (eller bara "kinesisk"), "tc" traditionell kinesiska och
 * "other" alla andra (koreanska, thai, indonesiska, europeiska …) eller flera språk i samma
 * titel. Ingen regel har "tc" eller "other", så sådana titlar får aldrig någon bild.
 */
type Lang = "en" | "jp" | "cn" | "tc" | "other";

const LANG_JP = /\b(jp|jpn|jap\w*|japansk\w*)\b|日本|日版/;
const LANG_TC = /\b(traditional|tc|t-chinese|trad)\b|繁體|繁体|繁中/;
const LANG_CN =
  /\b(cn|ch|chn|chi|chinese|kines\w*|zh|sc|s-chinese|simplified)\b|中文|简体|簡體|简中/;
const LANG_OTHER =
  /\b(kr|kor|korean|koreansk\w*|thai|th|thailand\w*|indonesian|indonesisk\w*|id|indo|de|ger|german|tysk\w*|fr|french|fransk\w*|it|ita|italian|italiensk\w*|es|spa|spanish|spansk\w*|pt|portuguese|portugisisk\w*)\b|한국|韓|泰/;
const LANG_EN = /\b(en|eng|english|engelsk\w*)\b/;

/** Språket titeln anger, eller null när den inte säger något. */
function langOf(t: string): Lang | null {
  const found = new Set<Lang>();
  if (LANG_JP.test(t)) found.add("jp");
  if (LANG_TC.test(t)) found.add("tc");
  else if (LANG_CN.test(t)) found.add("cn");
  if (LANG_OTHER.test(t)) found.add("other");
  if (LANG_EN.test(t)) found.add("en");
  if (found.size === 0) return null;
  // Två språk i samma titel: oklart vilken utgåva det är.
  if (found.size > 1) return "other";
  return [...found][0]!;
}

/** Packets språk stämmer: samma språk, eller inget angivet när regeln tillåter det. */
function langFits(lang: Lang | null, ruleLang: Lang, implicit: boolean): boolean {
  return lang === ruleLang || (lang === null && implicit);
}

/**
 * En regel för ett enskilt pack: `serie` säger vilken serie regeln hör till (en titel som
 * nämner två serier får ingen bild), `lang` är packets språk och `implicit` att regeln också
 * gäller titlar som inte anger något språk (seriens vanliga utgåva hos oss).
 */
interface PackRule {
  readonly serie: string;
  readonly re: RegExp;
  readonly key: PackKey;
  readonly lang: Lang;
  readonly implicit: boolean;
}

const en = (serie: string, re: RegExp, key: PackKey): PackRule => ({
  serie,
  re,
  key,
  lang: "en",
  implicit: true,
});
/** Serier som bara finns på japanska (titeln behöver inte säga "JP"). */
const jpOnly = (serie: string, re: RegExp, key: PackKey): PackRule => ({
  serie,
  re,
  key,
  lang: "jp",
  implicit: true,
});
/** Den japanska utgåvan av en serie som också finns på engelska: titeln måste säga JP. */
const jp = (serie: string, re: RegExp, key: PackKey): PackRule => ({
  serie,
  re,
  key,
  lang: "jp",
  implicit: false,
});

const RE_DESTINED = /\bdestin(ed)?\s*rivals?\b/;

/**
 * "Mega Evolution" är också förnamnet på delserierna (Phantasmal Flames, Pitch Black …): den
 * räknas inte som en andra serie när titeln nämner en av dem (seriesOf).
 */
const MEGA_EVOLUTION = "mega-evolution";

/** Enskilda pack. Ordningen spelar roll: första träffen vinner. */
const PACK_RULES: readonly PackRule[] = [
  jp("151", /\b151\b|ポケモンカード151/, "151-jp"),
  en("151", /\b151\b/, "scarlet-violet-151"),
  jp("30th", /\b30th\b/, "30th-celebration-jp"),
  en("30th", /\b30th\b/, "30th-celebration"),
  jp("op13", /\bop[\s-]?13\b/, "op13-jp"),
  en("op13", /\bop[\s-]?13\b/, "op13-en"),
  // Den förenklat kinesiska utgåvan av Terastal Festival heter "Terastal Grand Gathering".
  {
    serie: "terastal-gathering",
    re: /terastal\s*(grand\s*)?gathering|太晶盛聚/,
    key: "terastal-grand-gathering-cn",
    lang: "cn",
    implicit: true,
  },
  jpOnly("terastal-festival", /terastal\s*festival/, "terastal-festival"),
  jpOnly("mega-dream", /mega\s*dream/, "mega-dream-ex-jp"),
  jpOnly("storm-emeralda", /emeralda|storm\s*emerald/, "mega-storm-emeralda-jp"),
  jpOnly("inferno", /inferno/, "mega-inferno-jp"),
  en("prismatic", /prismatic/, "prismatic-evolutions"),
  en("black-bolt", /black\s*bolt/, "black-bolt"),
  en("white-flare", /white\s*fla/, "white-flare"),
  en("ascended", /ascended/, "ascended-heroes"),
  en("destined", RE_DESTINED, "destined-rivals"),
  en("phantasmal", /phantasmal/, "phantasmal-flames"),
  en("surging", /surging/, "surging-sparks"),
  en("fusion-strike", /fusion\s*strike/, "fusion-strike"),
  en("delta-reign", /delta\s*reign/, "delta-reign"),
  en("perfect-order", /perfect\s*order/, "perfect-order"),
  en("chaos-rising", /chaos\s*rising/, "chaos-rising"),
  en("pitch-black", /pitch\s*black/, "pitch-black"),
  en("journey-together", /journey\s*together/, "journey-together"),
  en("obsidian", /obsidian/, "obsidian-flames"),
  en("paldea-evolved", /paldea\s*evolved/, "paldea-evolved"),
  en("paldean-fates", /paldean\s*fates/, "paldean-fates"),
  en("paradox", /paradox/, "paradox-rift"),
  en("temporal", /temporal/, "temporal-forces"),
  en("twilight", /twilight/, "twilight-masquerade"),
  en("cosmic-eclipse", /cosmic\s*eclipse/, "cosmic-eclipse"),
  en("lost-origin", /lost\s*origin/, "lost-origin"),
  en("shrouded-fable", /shrouded\s*fable/, "shrouded-fable"),
  en("evolving-skies", /evolving\s*skies/, "evolving-skies"),
  en("roaring-skies", /roaring\s*skies/, "roaring-skies"),
  // Efter delserierna ovan (Phantasmal Flames, Pitch Black …), som också heter "Mega Evolution".
  en(MEGA_EVOLUTION, /\bmega\s*evolutions?\b/, "mega-evolution"),
  // XY Evolutions: bara "Evolutions" först i titeln eller efter "XY", aldrig "Mega Evolutions",
  // "Prismatic Evolutions" eller "Paldea Evolutions".
  en("xy-evolutions", /(^|\bxy\s*)evolutions\b/, "xy-evolutions"),
  en("inklands", /inklands/, "lorcana-into-the-inklands"),
  en("romance-dawn", /romance\s*dawn/, "op01-romance-dawn"),
];

/** Serierna (PACK_RULES) som titeln nämner. */
function seriesOf(t: string): Set<string> {
  const found = new Set(PACK_RULES.filter((r) => r.re.test(t)).map((r) => r.serie));
  if (found.size > 1) found.delete(MEGA_EVOLUTION);
  return found;
}

/**
 * Slagen av låda, bundle, tin och liknande (globalt, för att räkna dem). Plural och
 * hopskrivet ("Bundles", "Boosterbox") räknas också; "tin" bara som eget ord (inte "Destin").
 */
const CONTAINER_KINDS: ReadonlyArray<readonly [string, RegExp]> = [
  ["bundle", /bundles?\b/],
  ["box", /box(es)?\b|ボックス|盒/],
  ["display", /displays?\b/],
  ["case", /cases?\b/],
  ["tin", /\b(mini\s*)?tins?\b|minitins?\b/],
  ["etb", /\b(etbs?|elite\s*trainer)\b/],
  ["blister", /blisters?\b/],
  ["kit", /kits?\b/],
  ["collection", /collections?\b/],
  ["pouch", /\bpouch(es)?\b/],
  ["checklane", /\bcheck\s*lanes?\b/],
];

/** Flera av samma vara ("3 pack", "2-pack", "x2", "Multipack"): ingen bild, det är en annan vara. */
const RE_MULTIPLE =
  /\b\d{1,2}\s*-?\s*packs?\b|\bx\s*[2-9]\d*\b|\b[2-9]\d*\s*x\b|\bmulti\s*-?\s*packs?\b/;

/** Slagen av behållare titeln nämner ("Booster Box Case" → box och case). */
function containerKinds(t: string): Set<string> {
  // En "Elite Trainer Box" är ett slag, inte två.
  const s = t.replace(/elite\s*trainer\s*box(es)?/g, "etb");
  return new Set(CONTAINER_KINDS.filter(([, re]) => re.test(s)).map(([k]) => k));
}

/**
 * Lådor, bundles och tin med egen bild: [serie, slag, språk, nyckel]. Slaget skrivs i
 * singular; plural ("Booster Bundles", "Mini Tins") får ingen bild, eftersom det kan vara
 * flera i en förpackning.
 */
const CONTAINER_RULES: ReadonlyArray<readonly [RegExp, RegExp, Lang, PackKey]> = [
  [/\b151\b/, /bundle\b/, "en", "scarlet-violet-151-bundle"],
  [/\b151\b/, /\bmini\s*tin\b/, "en", "151-mini-tin"],
  [/\b30th\b/, /bundle\b/, "en", "30th-celebration-bundle"],
  [/ascended/, /bundle\b/, "en", "ascended-heroes-bundle"],
  [RE_DESTINED, /bundle\b/, "en", "destined-rivals-bundle"],
  [/prismatic/, /bundle\b/, "en", "prismatic-evolutions-bundle"],
  [/shrouded\s*fable/, /bundle\b/, "en", "shrouded-fable-bundle"],
  [/mega\s*dream/, /box\b/, "jp", "mega-dream-ex-box-jp"],
];

/** En enda (singular) booster box, med kinesiskt 盒 eller box. */
const SINGLE_BOX = /box\b|盒/;

/** 151C (förenklad kinesiska 收集啦151): fyra varianter, var och en med pack och låda. */
const VARIANTS_151C: ReadonlyArray<readonly [RegExp, string]> = [
  [/gathering|聚/, "gathering"],
  [/surprise|惊|驚/, "surprise"],
  [/journey|旅/, "journey"],
  [/hope|望/, "hope"],
];

function key151c(t: string, container: boolean, lang: Lang | null): PackKey | null {
  // 151C finns bara på förenklad kinesiska.
  if (lang !== "cn" && lang !== null) return null;
  const found = VARIANTS_151C.filter(([re]) => re.test(t));
  // Ingen eller flera varianter: oklart vilken vara det är.
  if (found.length !== 1) return null;
  if (container && !SINGLE_BOX.test(t)) return null;
  const candidate = `151c-${found[0]![1]}${container ? "-box" : ""}-cn`;
  return candidate in PACK_IMAGES ? (candidate as PackKey) : null;
}

function keyGemPack(t: string, container: boolean, lang: Lang | null): PackKey | null {
  // Gem pack finns bara på förenklad kinesiska.
  if (lang !== "cn" && lang !== null) return null;
  const m = /gem\s*pack\s*(?:vol(?:ume)?\.?\s*)?(\d+)\b/.exec(t);
  if (!m) return null;
  if (container && !SINGLE_BOX.test(t)) return null;
  const candidate = `gem-pack-vol${Number(m[1])}${container ? "-box" : ""}-cn`;
  return candidate in PACK_IMAGES ? (candidate as PackKey) : null;
}

function keyPsa(t: string): PackKey | null {
  // "PSA 9.5" är inte PSA 9.
  const grade = /\bpsa\s*(10|9)(?![.,\d])/.exec(t)?.[1];
  if (!grade || langOf(t) !== "jp" || !/art\s*rare/.test(t)) return null;
  const piplup = /piplup/.test(t);
  const psyduck = /psyduck/.test(t);
  if (piplup === psyduck) return null;
  if (piplup) return grade === "10" ? "psa-piplup-10-jp" : "psa-piplup-9-jp";
  return grade === "10" ? "psa-psyduck-10-jp" : "psa-psyduck-9-jp";
}

/** 151 med en 151C-variant ("151 C Journey", "151 Surprise") är 151C, inte engelska 151. */
const RE_151C = /\b151\s*c\b|收集啦/;
const RE_151C_VARIANT = /gathering|surprise|journey|hope/;

/** Titelns bildnyckel, eller null när det inte finns någon (säker) bild. */
export function packKey(title: string | null | undefined): PackKey | null {
  const t = normalizeTitleName(title);
  if (!t) return null;
  if (Object.hasOwn(TITLE_KEYS, t)) return TITLE_KEYS[t]!;

  if (RE_MULTIPLE.test(t)) return null;
  // Graderade kort: bara sin egen bild.
  if (/\b(psa|cgc|bgs|beckett|graded)\b|graderad/.test(t)) return keyPsa(t);
  // Tillbehör: bara de exakta titlarna i registret (TCG Picks), aldrig en gissning, så att
  // t.ex. "Penny Sleeves" eller en "Magnetic Toploader" inte får fel bild. Normaliserat
  // namn, alltså "parm" för "pärm".
  if (
    /sleeve|toploader|top\s*loader|slab|card\s*saver|binder|\bparm\b|\bmapp\b|portfolio|deck\s*box|tcg\s*picks/.test(
      t,
    )
  )
    return null;

  // Våra egna produkter.
  if (/mystery/.test(t)) {
    // Mystery pack PLUS (och andra varianter) har ingen egen bild ännu, även "Premium PLUS".
    if (/\bplus\b|\+|\bdeluxe\b|\bxl\b/.test(t)) return null;
    if (/^mystery\s*pack\s*premium$/.test(t)) return "mystery-pack-premium";
    return /^mystery\s*pack$/.test(t) ? "mystery-pack" : null;
  }
  if (/\brandom\s*ex\b|slumpat\s*ex/.test(t))
    return /^random\s*ex(-kort)?$/.test(t) ? "random-ex" : null;
  if (/\brandom\s*ir\b|slumpat\s*ir/.test(t))
    return /^random\s*ir(-kort)?$/.test(t) ? "random-ir" : null;

  const kinds = containerKinds(t);
  // Behållare i behållare ("Booster Box Case", "Bundle Display"): bara den exakta varan.
  if (kinds.size > 1) return null;
  const container = kinds.size === 1;
  const lang = langOf(t);
  const series = seriesOf(t);

  const is151c = RE_151C.test(t) || (/\b151\b/.test(t) && RE_151C_VARIANT.test(t));
  const isGem = /gem\s*pack/.test(t);
  // Två produkter i samma titel ("Black Bolt / White Flare"): ingen bild.
  const products =
    series.size + (is151c ? 1 : 0) + (isGem ? 1 : 0) - (is151c && series.has("151") ? 1 : 0);
  if (products > 1) return null;
  if (is151c) return key151c(t, container, lang);
  if (isGem) return keyGemPack(t, container, lang);

  if (container) {
    for (const [serie, kind, ruleLang, key] of CONTAINER_RULES) {
      if (!serie.test(t) || !kind.test(t)) continue;
      return langFits(lang, ruleLang, true) ? key : null;
    }
    return null;
  }
  for (const rule of PACK_RULES) {
    if (!rule.re.test(t)) continue;
    if (langFits(lang, rule.lang, rule.implicit)) return rule.key;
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
