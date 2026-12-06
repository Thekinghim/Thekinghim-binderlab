"use client";

/**
 * Andra steget efter en sparad påfyllning eller inventering (Lager, Att göra): antalet till
 * Awish i ett eget anrop, så att dialogen svarar direkt. Raden går från "Skickar till Awish…"
 * till beskedet (samma text som Fyll på). Svarar inte servern står automaten kvar som
 * väntande, och det automatiska försöket skickar antalet.
 */

import { useCallback, useState } from "react";

import { pushRefillsToAwish, type AwishPushStatus } from "@/app/(app)/drift/actions";

export type AwishPushLine =
  | { readonly state: "sending" }
  | { readonly state: "done"; readonly status: AwishPushStatus }
  | { readonly state: "unreached" };

export const AWISH_SENDING = "Skickar till automaten…";
export const AWISH_UNREACHED = "Kom inte fram till servern. Appen skickar antalet senare.";

/** Texten på raden. */
export function awishLineText(line: AwishPushLine): string {
  if (line.state === "sending") return AWISH_SENDING;
  if (line.state === "unreached") return AWISH_UNREACHED;
  return line.status.message;
}

/** Tonen: grön när Awish fick antalet, annars en varning (inte kopplad, fel, kvar). */
export function awishLineTone(line: AwishPushLine): "ok" | "neutral" | "critical" {
  if (line.state !== "done") return "neutral";
  if (line.status.state === "sent") return "ok";
  return line.status.state === "error" || line.status.state === "partial" ? "critical" : "neutral";
}

export function useAwishPush() {
  const [line, setLine] = useState<AwishPushLine | null>(null);
  const push = useCallback(async (machineIds: readonly string[] | undefined) => {
    if (!machineIds || machineIds.length === 0) {
      setLine(null);
      return null;
    }
    setLine({ state: "sending" });
    let next: AwishPushLine | null;
    try {
      const res = await pushRefillsToAwish([...machineIds]);
      next = !res.ok
        ? { state: "unreached" }
        : res.awish
          ? { state: "done", status: res.awish }
          : null;
    } catch {
      next = { state: "unreached" };
    }
    setLine(next);
    return next;
  }, []);
  const reset = useCallback(() => setLine(null), []);
  return { line, push, reset };
}
