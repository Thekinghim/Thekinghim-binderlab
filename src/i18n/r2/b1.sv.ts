/**
 * Batch 1: svenska texter för kön och Awish i Fyll på ("varje påfyllning når Awish, eller
 * säger tydligt att den inte gjorde det").
 *
 * Bara batch 1 ändrar den här filen och ./b1.en.ts. Texterna nås som `t.r2.b1.<nyckel>`.
 * Engelskan i ./b1.en.ts måste ha exakt samma nycklar (typen R2B1 och i18n.test.ts).
 * Importera aldrig från "../sv" (cirkel).
 */

import { packs } from "../words.sv";

export const b1 = {
  queue: {
    /** Inloggningen har gått ut: kön ligger kvar tills man loggar in igen. */
    loginAgain: (n: number) =>
      n === 1
        ? "Logga in igen för att skicka 1 påfyllning. Den ligger kvar i telefonen."
        : `Logga in igen för att skicka ${n} påfyllningar. De ligger kvar i telefonen.`,
    loginLink: "Logga in igen",
    /** Kvittot innan servern har bekräftat: inte "Klart!". */
    queuedTitle: (n: number) => `I kö: ${packs(n)}`,
    queuedOffline: "Sparat i telefonen. Skickas när du får nät.",
    queuedRetry: "Sparat i telefonen. Kunde inte sparas just nu – appen försöker igen själv.",
    queuedLogin: "Sparat i telefonen. Logga in igen för att skicka.",
    queuedServer: "Sparat i telefonen. Servern svarade inte – appen försöker igen själv.",
    /** Utan IndexedDB: kön kan inte sparas i telefonen (en gång). */
    noBrowserQueue:
      "Den här webbläsaren kan inte spara påfyllningar utan nät. Tryck Klar igen när du har nät – det blir inte dubbelt.",
    retry: "Försök igen",
    remove: "Ta bort",
    removeAsk: "Påfyllningen räknas inte. Ta bort?",
    removeYes: "Ja, ta bort",
    removeNo: "Nej",
    retried: "Skickas igen.",
  },
  awish: {
    sending: "Skickar till automaten…",
    unreached: "Kom inte fram till servern. Appen skickar antalet senare.",
    manual: "Sparat i Binderlab. Automaten uppdateras inte automatiskt – säg till ägaren.",
  },
};

export type R2B1 = typeof b1;
