/**
 * Läser hyllorna i automaten med Claude: vilka fack ser tomma ut? Bara glasrutan skickas
 * (beskuren i smart.ts), aldrig hela bilden, och svaret är bara facknummer. Räknas in i
 * månadens AI-tak (ai_runs, purpose 'camera_shelf').
 */

import "server-only";

import Anthropic from "@anthropic-ai/sdk";
import { sql } from "drizzle-orm";
import { z } from "zod";

import { getServiceDb } from "@/db/client";
import { budgetFrom, costOre, type TokenUsage } from "@/server/assistant/advisor/pricing";
import { budgetState } from "@/server/assistant/advisor/service";
import { assistantConfigFrom } from "@/server/assistant/config";

import type { EmptyLane } from "./smart-model";

export type ShelfAnswer = { readonly readable: boolean; readonly empty: readonly number[] };
export interface ShelfReader {
  readonly model: string;
  read(jpeg: Buffer, lanes: readonly EmptyLane[]): Promise<{ answer: unknown; usage: TokenUsage }>;
}

const TOOL = {
  name: "spara_facken",
  description: "Sparar vilka fack som ser tomma ut i bilden.",
  strict: true,
  input_schema: {
    type: "object" as const,
    additionalProperties: false,
    required: ["lasbar", "fack"],
    properties: {
      lasbar: {
        type: "boolean",
        description: "false när hyllorna inte går att se (skymda, suddiga eller speglingar).",
      },
      fack: {
        type: "array",
        description: "Bara fack som ser tomma ut. Tom lista när inget gör det.",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["nummer", "sakerhet"],
          properties: {
            nummer: { type: "integer" },
            sakerhet: { type: "string", enum: ["hog", "osaker"] },
          },
        },
      },
    },
  },
};

const INSTRUCTIONS = `Du ser glasrutan på en varuautomat med samlarkort, filmad snett uppifrån av en övervakningskamera. Varorna hänger eller står i spiraler på hyllor. Facknumren står på små skyltar på hyllkanterna och ökar från vänster till höger. Fack 1-10 är översta hyllan, 11-20 nästa och så vidare. En bred vara kan ta flera platser, så alla nummer finns inte.

Avgör för varje fack i listan om det ser TOMT ut: spiralen är tom ända längst fram och ingen vara syns i den.
- Säkerhet "hog" bara när du tydligt ser den tomma spiralen och är säker på vilket fack det är.
- Speglingar, mörker, låg upplösning eller skymd sikt är inte tomt. Är du tveksam: "osaker", eller utelämna facket.
- Går hyllorna inte att se: lasbar = false.
- Strunta helt i personer. Beskriv dem aldrig.

Svara bara genom att anropa spara_facken.`;

export function shelfReader(env: NodeJS.ProcessEnv = process.env): ShelfReader | null {
  const config = assistantConfigFrom(env);
  if (config.status !== "ready" || config.provider !== "anthropic") return null;
  const client = new Anthropic({ apiKey: config.apiKey, maxRetries: 0, timeout: 60_000 });
  return {
    model: config.model,
    async read(jpeg, lanes) {
      const message = await client.messages.create({
        model: config.model,
        max_tokens: 6_000,
        thinking: { type: "adaptive" },
        output_config: { effort: "medium" },
        system: INSTRUCTIONS,
        tools: [TOOL],
        tool_choice: { type: "auto" },
        messages: [
          {
            role: "user",
            content: [
              {
                type: "image",
                source: { type: "base64", media_type: "image/jpeg", data: jpeg.toString("base64") },
              },
              {
                type: "text",
                text: `Fack som ska ha varor just nu: ${lanes.map((l) => l.slotNo).join(", ")}.`,
              },
            ],
          },
        ],
      });
      const call = message.content.find((b) => b.type === "tool_use" && b.name === TOOL.name);
      return {
        answer:
          message.stop_reason !== "max_tokens" && call?.type === "tool_use" ? call.input : null,
        usage: {
          inputTokens: message.usage.input_tokens,
          outputTokens: message.usage.output_tokens,
          cacheReadTokens: message.usage.cache_read_input_tokens ?? 0,
          cacheWriteTokens: message.usage.cache_creation_input_tokens ?? 0,
        },
      };
    },
  };
}

const answerSchema = z.object({
  lasbar: z.boolean(),
  fack: z
    .array(z.object({ nummer: z.number().int(), sakerhet: z.enum(["hog", "osaker"]) }))
    .max(200),
});

/** Bara fack som finns i listan och som modellen är säker på. null = svaret gick inte att använda. */
export function parseShelf(raw: unknown, lanes: readonly EmptyLane[]): ShelfAnswer | null {
  const parsed = answerSchema.safeParse(raw);
  if (!parsed.success) return null;
  const known = new Set(lanes.map((l) => l.slotNo));
  const empty = parsed.data.fack
    .filter((f) => f.sakerhet === "hog" && known.has(f.nummer))
    .map((f) => f.nummer);
  const unique = [...new Set(empty)].sort((a, b) => a - b);
  // Nästan allt tomt på en gång är en dålig bild, inte en tom automat.
  const readable = parsed.data.lasbar && unique.length <= Math.max(3, lanes.length * 0.6);
  return { readable, empty: readable ? unique : [] };
}

export type ShelfResult = ShelfAnswer | "budget" | "ai";

/** En läsning inom månadens tak. Kastar aldrig för fel hos AI-tjänsten. */
export async function readShelf(
  orgId: string,
  jpeg: Buffer,
  lanes: readonly EmptyLane[],
  reader: ShelfReader,
  now: Date,
): Promise<ShelfResult> {
  const db = getServiceDb();
  if ((await budgetState(db, now)).exceeded) return "budget";
  const started = Date.now();
  let usage: TokenUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  let answer: ShelfAnswer | null = null;
  let error: string | null = null;
  try {
    const r = await reader.read(jpeg, lanes);
    usage = r.usage;
    answer = parseShelf(r.answer, lanes);
    if (!answer) error = "Svaret gick inte att använda.";
  } catch (e) {
    // Bara felkoden och sorten, aldrig förfrågan.
    error =
      e instanceof Anthropic.APIError
        ? `Claude API ${e.status ?? "utan svar"} ${e.type ?? ""} ${/credit balance/i.test(e.message) ? "credit" : ""}`.trim()
        : e instanceof Error
          ? e.name.slice(0, 100)
          : "Fel";
  }
  await db.execute(sql`
    insert into public.ai_runs (organization_id, trigger, status, model, purpose, input_tokens,
      output_tokens, cache_read_tokens, cache_write_tokens, cost_ore, error, duration_ms)
    values (${orgId}::uuid, 'cron', ${answer ? "ok" : "error"}, ${reader.model}, 'camera_shelf',
      ${usage.inputTokens}, ${usage.outputTokens}, ${usage.cacheReadTokens},
      ${usage.cacheWriteTokens}, ${costOre(reader.model, usage, budgetFrom(process.env).usdSek)},
      ${error}, ${Date.now() - started})`);
  return answer ?? "ai";
}
