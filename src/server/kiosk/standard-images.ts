/**
 * Standardbilder till automatens fack (Egen app): produktbilder som följer med hemsidan i
 * public/automat-bilder. De används bara när titeln inte har någon egen uppladdad bild
 * (kiosk_media); en uppladdad bild vinner alltid.
 *
 * Automaten hämtar bilden utan inloggning (src/server/auth/paths.ts) och bara från sin egen
 * basadress, därför är värden fast och inte APP_URL. Filnamnet har början av sha256: en ny bild
 * får ett nytt namn, och automaten kontrollerar hela summan efter hämtningen.
 * Lokalt (APP_ENV=development) och i testerna finns ingen standardbild om inte
 * KIOSK_STANDARD_IMAGE_BASE är satt.
 */

export const KIOSK_STANDARD_IMAGE_PATH = "/automat-bilder";

/** Samma adress som automatens app är kopplad till (SyncState.DEFAULT_BASE_URL). */
const PRODUCTION_BASE = "https://thekinghim-binderlab.vercel.app";

type Env = Readonly<Record<string, string | undefined>>;

/** Titelns namn (gemener) → filen. */
export const KIOSK_STANDARD_IMAGES: Readonly<
  Record<string, { readonly file: string; readonly sha256: string }>
> = {
  "surging sparks": {
    file: "surging-sparks.0258e7bb.webp",
    sha256: "0258e7bb5832328476165b7c1c5551711169049dce263b16a93623232c0994ac",
  },
  "mystery pack": {
    file: "mystery-pack.1cc78ce9.webp",
    sha256: "1cc78ce96ee995f49f4ace5e8c82fcfc4ceb7471be2e601444bee8dc22453d53",
  },
  "mystery pack premium": {
    file: "mystery-pack-premium.3a069c2f.webp",
    sha256: "3a069c2f0b38509e8e92fe4f23272bfe6a335adf11d057e1b41cec79f319109b",
  },
  "mystery pack ultra": {
    file: "mystery-pack-ultra.eff2d023.webp",
    sha256: "eff2d023fb28ef4d83658ceada6f55e570327228d937bee3c1586c77799ff8eb",
  },
  "mystery pack legend": {
    file: "mystery-pack-legend.35549385.webp",
    sha256: "35549385e36c6ab432700c099b0811e6737f344ce2fb95ba5b55b5ebe19b7ae2",
  },
  "30th celebration": {
    file: "30th-celebration.74e3eef3.webp",
    sha256: "74e3eef3337dad9e025b0b925b9df773d2001d34f6d4254c01cd64c11e45d165",
  },
  "151c surprise (chinese)": {
    file: "151c-surprise.caf88938.webp",
    sha256: "caf88938f161c0a0c98c59c856adc3f3143902ce2ac9b2b8c399a3582fe9bdb8",
  },
  "ascended heroes": {
    file: "ascended-heroes.c10015e0.webp",
    sha256: "c10015e07ba44bee3664d18502ed7b118890555dc43787b0103b5465d40fe787",
  },
  "prismatic evolution": {
    file: "prismatic-evolutions.1c44889d.webp",
    sha256: "1c44889db0ad856bbc5f08cbbba8e33da4360313f496829d93d40f553296229b",
  },
};

function standardImageOf(titleName: string | null) {
  const key = titleName?.trim().toLowerCase() ?? "";
  return Object.hasOwn(KIOSK_STANDARD_IMAGES, key) ? (KIOSK_STANDARD_IMAGES[key] ?? null) : null;
}

/** Bilden som skickas till automaten, eller null. */
export function kioskStandardImage(
  titleName: string | null,
  env: Env = process.env,
): { url: string; sha256: string } | null {
  const image = standardImageOf(titleName);
  if (!image) return null;
  const base =
    env.KIOSK_STANDARD_IMAGE_BASE?.trim() ||
    (env.APP_ENV === "production" ? PRODUCTION_BASE : null);
  if (!base) return null;
  return {
    url: `${base.replace(/\/+$/, "")}${KIOSK_STANDARD_IMAGE_PATH}/${image.file}`,
    sha256: image.sha256,
  };
}

/** Samma bild på webbens sidor (samma ursprung), eller null. */
export function kioskStandardImageSrc(titleName: string | null): string | null {
  const image = standardImageOf(titleName);
  return image ? `${KIOSK_STANDARD_IMAGE_PATH}/${image.file}` : null;
}
