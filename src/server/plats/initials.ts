/** Initialer för OwnTracks och kartan ("Var är vi"). Ren funktion, kan användas i klienten. */

/** Två bokstäver för OwnTracks och kartan: "William Björkman" → "WB", "Mike" → "MI". */
export function initials(name: string): string {
  const words = name
    .normalize("NFKC")
    .split(/[\s._-]+/)
    .map((w) => w.replace(/[^\p{L}\p{N}]/gu, ""))
    .filter(Boolean);
  const two =
    words.length >= 2 ? words[0]!.charAt(0) + words[1]!.charAt(0) : (words[0] ?? "").slice(0, 2);
  return (two || "??").toLocaleUpperCase("sv-SE");
}
