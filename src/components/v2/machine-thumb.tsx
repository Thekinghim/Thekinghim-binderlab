import { cn } from "@/lib/cn";
import { DEFAULT_MACHINE_LOOK, type MachineLook } from "@/lib/machine-look";

import { MachineGlyph, type GlyphSize } from "./machine-glyph";

/**
 * Automatens bild i listor och kort: den riktiga automaten (MachineGlyph) med automatens eget
 * utseende (machines.appearance): svart med stjärnor, gul eller Vndy (bred, glasfront). Utan
 * `look` = svart med stjärnor. Rutans bredd följer utseendet (data-look, Vndy är bredare).
 *
 * Dekor: automatens namn står alltid bredvid, så bilden är aria-hidden.
 * Storlekar (höjd): xs 26 (listrader), sm 40, md 64 (kort), lg 96 (butikskortets huvud).
 * Höjden sätts i CSS (--h, så att sidor kan krympa den); bilden skalas till rutan.
 * CSS: src/styles/v2.css, blocket "Automatbild".
 */
export type MachineThumbSize = "xs" | "sm" | "md" | "lg";

/**
 * Bildens detaljnivå per storlek. Upp till 64 px den enkla bilden (skärmen en färg, inga
 * packbilder eller ordmärke som blir grus); 96 px är exakt glyfens m.
 */
const GLYPH_SIZE: Readonly<Record<MachineThumbSize, GlyphSize>> = {
  xs: "xs",
  sm: "s",
  md: "s",
  lg: "m",
};

/** Vndy (bred, glasfront): redan 64 px bär m-bildens hyllor, sidopanel och ordmärke. */
const VNDY_GLYPH_SIZE: Readonly<Record<MachineThumbSize, GlyphSize>> = {
  ...GLYPH_SIZE,
  md: "m",
};

export function MachineThumb({
  size = "sm",
  look,
  className,
}: {
  machineId?: string | null;
  model?: string | null;
  /** Automatens utseende (machineLookOf(machines.appearance)). Utan = svart med stjärnor. */
  look?: MachineLook | null;
  size?: MachineThumbSize;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn("v2-mthumb", size, className)}
      data-look={look ?? DEFAULT_MACHINE_LOOK}
    >
      <MachineGlyph
        decorative
        look={look}
        size={(look === "vndy" ? VNDY_GLYPH_SIZE : GLYPH_SIZE)[size]}
      />
    </span>
  );
}
