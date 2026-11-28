/**
 * Svarets innehåll som det skickas tillbaka i nästa varv (och sparas i transkriptet).
 *
 * Normalt ordagrant: tänkande med signatur, verktygsanrop, serververktyg och compaction-block
 * ändras aldrig (preserved thinking på Opus 5.5 kontrollerar att prefixet är byte för byte
 * detsamma). Undantaget är en serverstyrd reserv mitt i svaret (fallbacks: "default"): då
 * står det avböjda partiella svaret före det sista fallback-blocket. Enligt API:t ska
 * tänkande, verktygsanrop och serververktyg utan sitt resultat FÖRE det sista fallback-blocket
 * utelämnas när svaret skickas tillbaka, medan text, parade serververktyg, fallback-blocket
 * på sin plats och allt efter det skickas som vanligt. Verktygsanrop före gränsen kom från
 * modellen som avböjde och får aldrig köras.
 */

import type Anthropic from "@anthropic-ai/sdk";

type Block = Anthropic.Beta.BetaContentBlock;

/** Serververktygens resultatblock (har tool_use_id och hör till ett server_tool_use). */
function resultFor(block: Block): string | null {
  if (block.type === "server_tool_use" || block.type === "text" || block.type === "fallback")
    return null;
  const id = (block as { tool_use_id?: unknown }).tool_use_id;
  return block.type.endsWith("_tool_result") && typeof id === "string" ? id : null;
}

export function echoContent(content: readonly Block[]): Block[] {
  let boundary = -1;
  for (let i = content.length - 1; i >= 0; i--) {
    if (content[i]!.type === "fallback") {
      boundary = i;
      break;
    }
  }
  if (boundary < 0) return [...content];
  const before = content.slice(0, boundary);
  const results = new Set(before.map(resultFor).filter((id): id is string => id !== null));
  const pairedUses = new Set(
    before
      .filter((b) => b.type === "server_tool_use" && results.has(b.id))
      .map((b) => (b as Anthropic.Beta.BetaServerToolUseBlock).id),
  );
  const kept = before.filter((b) => {
    if (b.type === "text" || b.type === "fallback") return true;
    if (b.type === "server_tool_use") return pairedUses.has(b.id);
    const id = resultFor(b);
    if (id !== null) return pairedUses.has(id);
    // Tänkande, verktygsanrop och okända modellinterna block före gränsen utelämnas.
    return false;
  });
  return [...kept, ...content.slice(boundary)];
}
