import Image from "next/image";

import { cn } from "@/lib/cn";
import { PACK_IMAGES, packInitials, packKey } from "@/lib/pack-image";

/**
 * Höjder (px). Packen ska gå att känna igen direkt, så bilderna är större än i prototypen:
 * xs 40 (rader med många bilder, t.ex. automaternas remsor), s 48 (tabeller och listor),
 * m 64 (kort och titellistor), md 84 (standard), l 96 och xl 120 (framhävda ställen, arket
 * för ett fack i Fyll på), tile 118 (rutorna i Fyll på). Bilderna är 240 px höga, alltså
 * skarpa på 2×-skärm även i xl.
 */
const HEIGHT = { xs: 40, s: 48, m: 64, md: 84, l: 96, xl: 120, tile: 118 } as const;
export type PackSize = keyof typeof HEIGHT;

/** Packens format (bredd ÷ höjd) för plattan utan bild: samma som de flesta bilderna. */
const PLACEHOLDER_ASPECT = 131 / 240;

/**
 * Bredaste rutan (bredd ÷ höjd) en bild får ta. Lådor, bundles och tillbehör är bredare än
 * ett pack (upp till ungefär kvadratiska); de ritas mindre i en ruta med samma höjd
 * (object-fit: contain), så att rutnät och listor inte trycks isär.
 */
export const MAX_FRAME_ASPECT = 0.8;

/**
 * Packbilden för en titel (public/packs, via packKey). Dekor: titeln står alltid bredvid, så
 * bilden har tom alt-text. Ingen bild för titeln = en neutral platta i samma format med två
 * bokstäver (namnet som tooltip), eller inget alls med `placeholder={false}`.
 */
export function PackImage({
  title,
  size = "md",
  className,
  priority = false,
  placeholder = true,
}: {
  title: string | null | undefined;
  size?: PackSize;
  className?: string;
  priority?: boolean;
  placeholder?: boolean;
}) {
  const key = packKey(title);
  const height = HEIGHT[size];
  if (!key) {
    if (!placeholder || !title?.trim()) return null;
    const width = Math.round(PLACEHOLDER_ASPECT * height);
    return (
      <span
        aria-hidden="true"
        title={title}
        className={cn("v2-pk v2-pk-none", className)}
        style={{ height, width, fontSize: Math.max(8, Math.round(height / 4.5)) }}
      >
        {packInitials(title)}
      </span>
    );
  }
  const [w, h] = PACK_IMAGES[key];
  const width = Math.round(Math.min(w / h, MAX_FRAME_ASPECT) * height);
  return (
    <Image
      src={`/packs/${key}.webp`}
      alt=""
      aria-hidden="true"
      width={width}
      height={height}
      className={cn("v2-pk", size === "l" && "l", size === "xl" && "xl", className)}
      style={{ height, width }}
      priority={priority}
      // Bilderna är redan små webp i rätt storlek (240 px höga): ingen omräkning behövs.
      unoptimized
      draggable={false}
    />
  );
}

/** Små packbilder med namn ("▮ Prismatic Evolutions ▮ Black Bolt"). */
export function PackList({ titles, label }: { titles: readonly string[]; label?: string }) {
  return (
    <span className="inline-flex items-start gap-2.5 align-middle">
      {label ? <span className="flex-none leading-10">{label}</span> : null}
      <span className="flex flex-wrap gap-x-3 gap-y-1">
        {titles.map((t) => (
          <span key={t} className="inline-flex items-center gap-1.5">
            <PackImage title={t} size="xs" />
            {t}
          </span>
        ))}
      </span>
    </span>
  );
}
