/**
 * Automatisk titel för en vara i Vndy när namnet inte är exakt en titel eller ett alias
 * (det prövas först, i SQL, se ./import.ts autoMatchProducts). Ren funktion, utan databas.
 *
 * Vndys varor heter t.ex. "Paldean Fates Booster Pack", "Destined Rival Sleeved Bosster" eller
 * "Storm Emerald Booster Japanska", medan titlarna heter "Paldean Fates" och "Destin Rivals".
 * Regeln är försiktig, eftersom en fel titel är värre än ingen (ägaren väljer i Datakällor):
 *
 * - Namnen normaliseras: NFKC, gemener, utan accenter och skiljetecken, ett mellanslag.
 * - Språket läses ur namnet (japanska/japansk/japanese/jp/japan → jp, kinesisk/chinese/ch/cn →
 *   cn, engelska/english/eng → standard) och måste vara samma för varan och titeln. En titel
 *   utan språk i namnet får språket ur serien ("Japanska" i serien). Två språk i varans namn
 *   ("Japanska Chinese") ger ingen titel.
 * - Ett avslutande ord för ett enda pack tas bort: booster, booster pack, boosterpack, bosster,
 *   pack, sleeved booster/blister, checklane blister, blister (en sleeved blister är ett pack).
 * - Flera pack eller tillbehör (bundle, ETB, elite trainer box, tin, mini tin, box, display,
 *   case, collection, sleeves, toploader, slab, "25-pack" …) kopplas aldrig: de är inte ett
 *   pack av titeln. Samma gäller en titel vars namn är en sådan vara.
 * - Först samma normaliserade namn (titelns namn eller ett alias). Annars ett litet stavfel:
 *   plural-s, eller högst två tecken fel (Levenshtein) på namn med minst åtta tecken, ord för
 *   ord: samma antal ord (ett extra ord som "V" eller "X" kopplas aldrig), ett ändrat ord har
 *   minst fyra tecken (högst ett fel under sex tecken) och samma siffror ("OP 13" blir aldrig
 *   "OP 12"). Passar mer än en titel blir det ingen.
 */

export type VndyLang = "" | "jp" | "cn" | "kr";

export interface VndyNameKey {
  /** Namnet utan språk och förpackning, t.ex. "destined rival". */
  readonly key: string;
  readonly lang: VndyLang;
  /** Fler än ett språk i namnet ("Japanska Chinese"): kopplas aldrig automatiskt. */
  readonly langConflict: boolean;
  /** Flera pack eller ett tillbehör: kopplas aldrig automatiskt. */
  readonly multi: boolean;
  /** Talen i namnet i ordning (för stavfelsregeln). */
  readonly numbers: readonly string[];
}

export interface VndyTitleCandidate {
  readonly titleId: string;
  /** Titelns namn och alias. */
  readonly names: readonly string[];
  /** Titelns serie: språket där gäller när namnet inte har något ("Japanska"). */
  readonly series?: string | null;
}

const LANG: Record<string, VndyLang> = {
  japanska: "jp",
  japansk: "jp",
  japanese: "jp",
  jp: "jp",
  jap: "jp",
  jpn: "jp",
  japan: "jp",
  kinesisk: "cn",
  kinesiska: "cn",
  chinese: "cn",
  ch: "cn",
  cn: "cn",
  chn: "cn",
  koreansk: "kr",
  koreanska: "kr",
  korean: "kr",
  engelsk: "",
  engelska: "",
  english: "",
  eng: "",
};

/** Ord som betyder flera pack eller ett tillbehör (aldrig ett pack av titeln). */
const MULTI = new Set([
  "bundle",
  "bundles",
  "etb",
  "etbs",
  "elite",
  "tin",
  "tins",
  "minitin",
  "box",
  "boxes",
  "boosterbox",
  "display",
  "displays",
  "case",
  "cases",
  "collection",
  "collections",
  "sleeve",
  "sleeves",
  "toploader",
  "toploaders",
  "slab",
  "slabs",
  "binder",
  "portfolio",
  "album",
  "parm",
  "kortparm",
  "deckbox",
  "playmat",
  "deck",
  "decks",
  "kit",
  "premium",
  "chest",
]);

/** Avslutande ord för ett enda pack (tas bort från slutet av namnet). */
const SINGLE_PACK_TAIL = new Set([
  "booster",
  "boosters",
  "boosterpack",
  "bosster",
  "pack",
  "blister",
  "sleeved",
  "checklane",
]);

/** "25-pack", "3 pack", "10 st", "3x", "x3": flera enheter. */
const COUNT_PACK =
  /(?:^|[^\p{L}\p{N}])\d+\s*-?\s*(?:pack|pk|pcs|p|x)(?![\p{L}\p{N}])|(?:^|[^\p{L}\p{N}])\d+\s*-\s*st(?![\p{L}\p{N}])|(?:^|[^\p{L}\p{N}])\d+\s+st(?![\p{L}\p{N}])|(?:^|[^\p{L}\p{N}])x\s*\d+(?![\p{L}\p{N}])/u;

/** "10st" utan mellanslag: flera enheter, utom ordningstal ("1st Edition", "21st"). */
const COUNT_ST = /(?:^|[^\p{L}\p{N}])(\d+)st(?![\p{L}\p{N}])/gu;

function isOrdinalSt(digits: string): boolean {
  const n = Number(digits.slice(-2));
  return n % 10 === 1 && n !== 11;
}

function countPack(lower: string): boolean {
  if (COUNT_PACK.test(lower)) return true;
  for (const m of lower.matchAll(COUNT_ST)) {
    if (!isOrdinalSt(m[1]!)) return true;
  }
  return false;
}

/** Gemener utan accenter på latinska bokstäver (japansk kana ändras inte: ポ blir inte ホ). */
function clean(name: string): string {
  return name
    .normalize("NFKC")
    .toLowerCase()
    .normalize("NFD")
    .replace(/(\p{Script=Latin})\p{M}+/gu, "$1")
    .normalize("NFC");
}

/** Namnets nyckel: utan språk, förpackning för ett pack och skiljetecken. */
export function vndyNameKey(name: string): VndyNameKey {
  const lower = clean(name);
  let multi = countPack(lower);
  const words = lower
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(" ")
    .filter((w) => w !== "");
  const langs = new Set<VndyLang>();
  const kept: string[] = [];
  for (const w of words) {
    if (Object.hasOwn(LANG, w)) {
      const l = LANG[w]!;
      if (l !== "") langs.add(l);
      continue;
    }
    if (MULTI.has(w)) multi = true;
    kept.push(w);
  }
  while (kept.length > 1 && SINGLE_PACK_TAIL.has(kept[kept.length - 1]!)) kept.pop();
  const key = kept.join(" ");
  const lang: VndyLang = langs.size === 1 ? [...langs][0]! : "";
  return {
    key,
    lang,
    langConflict: langs.size > 1,
    multi,
    numbers: kept.filter((w) => /\d/.test(w)),
  };
}

function singular(key: string): string {
  return key
    .split(" ")
    .map((w) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w))
    .join(" ");
}

/** Levenshtein-avståndet, eller max + 1 när det är större än `max`. */
export function levenshtein(a: string, b: string, max = Infinity): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j += 1) {
      const v = Math.min(
        prev[j]! + 1,
        cur[j - 1]! + 1,
        prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      cur.push(v);
      if (v < best) best = v;
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length]!;
}

/** Minsta längd för stavfelsregeln. */
const FUZZY_MIN_LENGTH = 8;
const FUZZY_MAX_DISTANCE = 2;

/** Minsta längd på ett ord som får ett stavfel, och gränsen för ett fel i stället för två. */
const FUZZY_MIN_WORD = 4;
const FUZZY_TWO_EDITS_WORD = 6;

/**
 * Litet stavfel ord för ord: samma antal ord, varje ändrat ord har minst FUZZY_MIN_WORD
 * tecken och högst ett fel (två från FUZZY_TWO_EDITS_WORD tecken), högst två fel totalt.
 */
export function nearByWords(a: string, b: string): boolean {
  const aw = a.split(" ");
  const bw = b.split(" ");
  if (aw.length !== bw.length) return false;
  let total = 0;
  for (let i = 0; i < aw.length; i += 1) {
    const x = aw[i]!;
    const y = bw[i]!;
    if (x === y) continue;
    const shortest = Math.min(x.length, y.length);
    if (shortest < FUZZY_MIN_WORD) return false;
    const allowed = shortest >= FUZZY_TWO_EDITS_WORD ? 2 : 1;
    const d = levenshtein(x, y, allowed);
    if (d > allowed) return false;
    total += d;
    if (total > FUZZY_MAX_DISTANCE) return false;
  }
  return true;
}

function sameNumbers(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((n, i) => n === b[i]);
}

/**
 * Titeln för en vara i Vndy, eller null (ingen eller fler än en titel passar). Samma indata ger
 * alltid samma svar (ordningen på titlarna spelar ingen roll).
 */
export function matchVndyProductName(
  productName: string,
  titles: readonly VndyTitleCandidate[],
): string | null {
  const p = vndyNameKey(productName);
  if (p.multi || p.langConflict || p.key === "") return null;
  const pSing = singular(p.key);
  const exact = new Set<string>();
  const near = new Set<string>();
  for (const t of titles) {
    const series = t.series ? vndyNameKey(t.series) : null;
    const seriesLang = series && !series.langConflict ? series.lang : "";
    for (const name of t.names) {
      const k = vndyNameKey(name);
      if (k.multi || k.langConflict || k.key === "") continue;
      const lang = k.lang !== "" ? k.lang : seriesLang;
      if (lang !== p.lang) continue;
      if (k.key === p.key) {
        exact.add(t.titleId);
        continue;
      }
      if (!sameNumbers(k.numbers, p.numbers)) continue;
      const kSing = singular(k.key);
      if (kSing === pSing) {
        near.add(t.titleId);
        continue;
      }
      if (p.key.length < FUZZY_MIN_LENGTH || k.key.length < FUZZY_MIN_LENGTH) continue;
      if (nearByWords(pSing, kSing)) {
        near.add(t.titleId);
      }
    }
  }
  if (exact.size > 0) return exact.size === 1 ? [...exact][0]! : null;
  return near.size === 1 ? [...near][0]! : null;
}
