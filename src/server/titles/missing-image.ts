/**
 * Punkten "Titeln X saknar bild" (Att göra och Hem): aktiva titlar (inte arkiverade eller
 * sammanslagna, inte platshållarna "goods" och "test") som inte har någon packbild
 * (@/lib/pack-image, packKey). Plattan med initialer visas tills en riktig produktbild ligger
 * i public/packs – eller tills titeln arkiveras om den inte är en vara vi säljer.
 *
 * Bara ägare och admin; andra roller får en tom lista.
 */

import "server-only";

import { titlesWithoutImage } from "@/lib/pack-image";
import { getRoleFor } from "@/server/access";
import { loadMasterDataFor, type Viewer } from "@/server/data/core/loaders";

/** Namnen på de aktiva titlarna utan bild, i titellistans ordning. */
export async function loadTitlesWithoutImageFor(viewer: Viewer): Promise<string[]> {
  const role = await getRoleFor(viewer.user, viewer.organization.id);
  if (role !== "owner" && role !== "admin") return [];
  const master = await loadMasterDataFor(viewer);
  return titlesWithoutImage(master.titles.filter((t) => !t.archived && !t.mergedIntoId)).map(
    (t) => t.name,
  );
}

/** Som loadTitlesWithoutImageFor, men ett fel ger en tom lista (raden får inte fälla sidan). */
export async function loadTitlesWithoutImageSafe(viewer: Viewer): Promise<string[]> {
  try {
    return await loadTitlesWithoutImageFor(viewer);
  } catch (error) {
    console.error("[titlar] titlar utan bild kunde inte läsas:", error);
    return [];
  }
}
