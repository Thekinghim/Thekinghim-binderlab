/**
 * Kortsystemen: vilket system som drar pengarna i automaten och betalar ut dem
 * (machines.payment_provider, payouts.provider; 20270109000000_kortsystem.sql).
 */

export const CARD_PROVIDERS = ["nayax", "loomis"] as const;
export type CardProvider = (typeof CARD_PROVIDERS)[number];

export const DEFAULT_CARD_PROVIDER: CardProvider = "nayax";

export const CARD_PROVIDER_LABEL: Record<CardProvider, string> = {
  nayax: "Nayax",
  loomis: "Loomis Pay",
};

/** Värdet ur databasen som kortsystem; okänt eller tomt = Nayax. */
export function cardProviderOf(value: unknown): CardProvider {
  return value === "loomis" ? "loomis" : DEFAULT_CARD_PROVIDER;
}
