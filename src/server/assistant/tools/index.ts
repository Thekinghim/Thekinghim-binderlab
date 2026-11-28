/**
 * Assistentens verktyg och urvalet per roll. Modellen får bara verktyg som rollen har (och
 * som finns i sammanhanget: inga verktyg för fri analys, åtgärder, minne eller webben i en
 * demo), och loopen kontrollerar rollen igen innan ett verktyg körs (laddarna och RLS är
 * tredje och fjärde lagret). Det enda verktyget med fri SQL är sql_fraga (ägare och admin),
 * mot kurerade vyer i en READ ONLY-transaktion (tools/sql.ts).
 */

import "server-only";

import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";

import type { MemberRole } from "@/db/schema";

import type { ModelTool } from "../model-client";
import type { AssistantTool } from "./common";
import { insightsTool, keyMetricsTool, profitabilityTool } from "./economy";
import { actionsTool, proposeActionTool } from "./actions";
import {
  calculatorTool,
  dateForecastTool,
  intradayTool,
  paceTool,
  priceSimulationTool,
  storeResultTool,
} from "./helpers";
import { forgetMemoryTool, saveMemoryTool } from "./memory";
import { sqlTool } from "./sql";
import {
  bookkeepingTool,
  changeTool,
  contractsTool,
  lostSalesTool,
  machineStatusTool,
  ourStockTool,
  patternTool,
  pricesTool,
  storeShareTool,
  syncTool,
  visitPlanTool,
} from "./business";
import { forecastTool, purchasingTool } from "./purchasing";
import { coverageTool, lookupTool, salesTool, stockTool, todosTool } from "./stock";

export type { AssistantTool, ToolContext, ToolOutput } from "./common";
export { ToolInputError } from "./common";

/** Alla verktyg, i den ordning modellen ser dem (fast ordning: cachen kräver det). */
export const ALL_TOOLS: readonly AssistantTool<never>[] = [
  keyMetricsTool,
  profitabilityTool,
  insightsTool,
  purchasingTool,
  forecastTool,
  salesTool,
  stockTool,
  coverageTool,
  todosTool,
  lookupTool,
  changeTool,
  storeShareTool,
  pricesTool,
  patternTool,
  lostSalesTool,
  ourStockTool,
  visitPlanTool,
  machineStatusTool,
  contractsTool,
  bookkeepingTool,
  syncTool,
  actionsTool,
  // Assistenten v2 (sist, fast ordning).
  intradayTool,
  dateForecastTool,
  storeResultTool,
  priceSimulationTool,
  paceTool,
  calculatorTool,
  sqlTool,
  proposeActionTool,
  saveMemoryTool,
  forgetMemoryTool,
] as unknown as readonly AssistantTool<never>[];

export interface ToolScope {
  /** Organisationen är en demo: inga v2-verktyg med fri analys, åtgärder, minne eller webben. */
  readonly demo?: boolean;
}

/** Verktygen som rollen får (i sammanhanget). */
export function toolsForRole(
  role: MemberRole,
  scope: ToolScope = {},
): readonly AssistantTool<never>[] {
  return ALL_TOOLS.filter(
    (t) => t.roles.includes(role) && (!t.available || t.available({ demo: scope.demo, role })),
  );
}

/** Är webbsökningen påslagen (ASSISTANT_WEB=off stänger av den)? */
export function webSearchEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return (env.ASSISTANT_WEB ?? "").trim().toLowerCase() !== "off";
}

/**
 * Webbsökningen (serververktyg, körs hos Anthropic): marknadspriser och sådant som inte finns
 * i appen. Bara ägare och admin, aldrig i en demo. Inget eager_input_streaming (gäller inte
 * serververktyg).
 */
export const WEB_SEARCH_TOOL: Anthropic.Beta.BetaWebSearchTool20260209 = {
  type: "web_search_20260209",
  name: "web_search",
  max_uses: 5,
  user_location: { type: "approximate", country: "SE", timezone: "Europe/Stockholm" },
};

export function webSearchFor(role: MemberRole, scope: ToolScope = {}): boolean {
  return (role === "owner" || role === "admin") && scope.demo !== true && webSearchEnabled();
}

/** API-definitionerna för rollen: egna verktyg och (för ägare och admin) webbsökningen. */
export function modelToolsFor(
  tools: readonly AssistantTool<never>[],
  options: { webSearch: boolean },
): ModelTool[] {
  return [...tools.map(toModelTool), ...(options.webSearch ? [WEB_SEARCH_TOOL] : [])];
}

/** Verktyget som API-definition (JSON Schema ur zod-schemat). */
export function toModelTool(tool: AssistantTool<never>): Anthropic.Beta.BetaTool {
  const schema = z.toJSONSchema(tool.input as z.ZodType, { target: "draft-2020-12" }) as Record<
    string,
    unknown
  >;
  const inputSchema = { ...schema };
  delete inputSchema.$schema;
  return {
    name: tool.name,
    description: tool.description,
    input_schema: inputSchema as Anthropic.Beta.BetaTool["input_schema"],
    // Svaren strömmas: verktygsparametrarna valideras med zod innan verktyget körs.
    eager_input_streaming: true,
  };
}
