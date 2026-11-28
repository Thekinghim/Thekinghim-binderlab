"use client";

/**
 * Samtalet i skalet för helskärmschatten på /assistent: samma samtal som panelen på datorn
 * (AssistantPanelProvider), fältets text, sidan man kom från och en fråga som ska skickas
 * direkt (tips, "Fråga assistenten" på Hem). Utan serverkod.
 */

import { createContext, useContext } from "react";

import type { PageContext } from "@/server/assistant/page-context";

import type { AssistantConversation } from "./use-assistant-conversation";

export interface ChatOrigin {
  readonly page: PageContext;
  /** Sidans namn ("Hem", "Lönsamhet"). */
  readonly name: string;
}

export interface AssistantChatApi {
  readonly conversation: AssistantConversation;
  readonly input: string;
  setInput(v: string): void;
  /** Sidan helskärmschatten öppnades från (frågorna skickas med dess sammanhang), eller null. */
  readonly origin: ChatOrigin | null;
  clearOrigin(): void;
  /** En fråga som ska skickas så fort chatten är redo. */
  readonly pending: string | null;
  takePending(): string | null;
}

export const AssistantChatContext = createContext<AssistantChatApi | null>(null);

export function useAssistantChat(): AssistantChatApi | null {
  return useContext(AssistantChatContext);
}

/** Händelsen som sätter fokus i chattens fält (gnistan i sidhuvudet på /assistent). */
export const FOCUS_EVENT = "bl-ai-focus";
