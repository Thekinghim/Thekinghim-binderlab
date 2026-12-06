/**
 * Batch 1: English texts for the refill queue and sending counts to the machines.
 *
 * Same keys as ./b1.sv.ts (the type R2B1 and i18n.test.ts enforce it). Simple words for
 * someone who is not technical.
 */

import { packs } from "../words.en";
import type { R2B1 } from "./b1.sv";

export const b1: R2B1 = {
  queue: {
    loginAgain: (n) =>
      n === 1
        ? "Log in again to send 1 refill. It stays on this phone."
        : `Log in again to send ${n} refills. They stay on this phone.`,
    loginLink: "Log in again",
    queuedTitle: (n) => `Waiting to send: ${packs(n)}`,
    queuedOffline: "Saved on the phone. Sent when you have a connection.",
    queuedRetry: "Saved on the phone. Could not be saved right now – the app tries again.",
    queuedLogin: "Saved on the phone. Log in again to send.",
    queuedServer: "Saved on the phone. The server did not answer – the app tries again.",
    noBrowserQueue:
      "This browser cannot keep refills without a connection. Tap Done again when you are online – it will not count twice.",
    retry: "Try again",
    remove: "Remove",
    removeAsk: "This refill will not count. Remove it?",
    removeYes: "Yes, remove",
    removeNo: "No",
    retried: "Sending again.",
  },
  awish: {
    sending: "Sending to the machine…",
    unreached: "Could not reach the server. The app sends the numbers later.",
    manual: "Saved. The machine is not updated automatically – tell the owner.",
  },
};

/** The server's Swedish messages for batch 1, in English. */
export const serverErrors: Record<string, string> = {
  "Sparat i Binderlab. Awish uppdateras inte automatiskt – säg till ägaren.":
    "Saved. The machine is not updated automatically – tell the owner.",
  "Kunde inte sparas just nu. Appen försöker igen själv.":
    "Could not be saved right now. The app tries again.",
  "Kunde inte skicka till Awish just nu. Appen försöker igen själv.":
    "Could not send to the machine right now. The app tries again.",
  "Logga in igen.": "Log in again.",
};
