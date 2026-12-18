/**
 * Förhandsvisningen före "Skicka till automaten": vad som ändras mot den senast publicerade
 * versionen (rena regler, publish-model.test.ts). Raderna visas för ägare och admin (priserna
 * syns bara när `showPrices`). Fingeravtrycket (config-model.ts configFingerprint) jämförs när
 * användaren skickar: har utkastet ändrats sedan förhandsvisningen skickas inget.
 */

import { formatSek } from "@/lib/format";

import { COMMAND_KIND_LABEL } from "./commands-model";
import {
  canonicalJson,
  compareSlotCodes,
  slotImageKey,
  type ConfigBody,
  type ConfigSlot,
} from "./config-model";

const kr = (ore: number): string => (ore === 0 ? "ej i försäljning" : formatSek(ore / 100));

function slotTitle(s: ConfigSlot): string {
  return s.title ?? s.name;
}

/** Raderna som beskriver skillnaden mellan två versioner (äldst först i fackordning). */
export function publishDiff(
  prev: ConfigBody | null,
  next: ConfigBody,
  opts: { showPrices: boolean } = { showPrices: true },
): string[] {
  const lines: string[] = [];
  if (!prev || prev.slots.length === 0) {
    if (next.slots.length > 0)
      lines.push(`Facken skickas till automaten (${next.slots.length} st).`);
  }
  const wasStopped = prev?.machine.stopped ?? false;
  if (next.machine.stopped && !wasStopped) {
    lines.push(
      `Automaten stoppas${next.machine.stoppedReason ? `: ${next.machine.stoppedReason}` : "."}`,
    );
  } else if (!next.machine.stopped && wasStopped) {
    lines.push("Automaten startas igen.");
  }
  if (prev && prev.slots.length > 0) {
    const before = new Map(prev.slots.map((s) => [s.code, s]));
    const after = new Map(next.slots.map((s) => [s.code, s]));
    const codes = [...new Set([...before.keys(), ...after.keys()])].sort(compareSlotCodes);
    for (const code of codes) {
      const a = before.get(code);
      const b = after.get(code);
      if (!a && b) {
        lines.push(`Nytt fack ${code}: ${slotTitle(b)}.`);
        continue;
      }
      if (a && !b) {
        lines.push(`Fack ${code} tas bort.`);
        continue;
      }
      if (!a || !b) continue;
      if (a.titleId !== b.titleId || a.name !== b.name) {
        lines.push(`${code}: ${slotTitle(a)} → ${slotTitle(b)}.`);
      }
      if (opts.showPrices && a.priceOre !== b.priceOre) {
        lines.push(`${code}: pris ${kr(a.priceOre)} → ${kr(b.priceOre)}.`);
      }
      if (a.capacity !== b.capacity) {
        lines.push(`${code}: kapacitet ${a.capacity ?? "okänd"} → ${b.capacity ?? "okänd"}.`);
      }
      // Titelns bild (kiosk_media): en ny eller bytt bild ändrar fingeravtrycket, så den syns här.
      const imageBefore = slotImageKey(a);
      const imageAfter = slotImageKey(b);
      if (imageBefore !== imageAfter) {
        lines.push(
          imageAfter === null
            ? `${code}: bilden tas bort.`
            : imageBefore === null
              ? `${code}: ny bild.`
              : `${code}: bytt bild.`,
        );
      }
      if (a.stopped !== b.stopped)
        lines.push(b.stopped ? `${code} stoppas.` : `${code} startas igen.`);
      if (a.hidden !== b.hidden) lines.push(b.hidden ? `${code} döljs.` : `${code} visas igen.`);
      if (a.motorAddr !== b.motorAddr || a.motorSlot !== b.motorSlot) {
        lines.push(`${code}: motor ${a.motorAddr}/${a.motorSlot} → ${b.motorAddr}/${b.motorSlot}.`);
      }
    }
  }
  // Steg 4: skärmens tema (packens bilder ingår, så en ny bild syns också här).
  const prevTheme = prev?.theme ?? null;
  if (canonicalJson(prevTheme) !== canonicalJson(next.theme ?? null)) {
    lines.push(
      next.theme
        ? prevTheme
          ? "Skärmens tema uppdateras."
          : "Skärmens tema skickas."
        : "Skärmens tema tas bort (automaten använder sitt eget).",
    );
  }
  const sent = new Set((prev?.commands ?? []).map((c) => c.id));
  for (const c of next.commands) {
    if (sent.has(c.id)) continue;
    const amount =
      c.kind === "count"
        ? `${c.quantity}`
        : c.kind === "refill"
          ? `+${c.quantity}`
          : `−${c.quantity}`;
    lines.push(`${COMMAND_KIND_LABEL[c.kind]} ${amount} i ${c.slot}.`);
  }
  return lines;
}
