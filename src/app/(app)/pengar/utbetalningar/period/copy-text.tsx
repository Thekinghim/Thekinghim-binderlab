"use client";

import { Button } from "@/components/v2/button";
import { toastV2 } from "@/components/v2/toast";

/** Kopierar sammanställningen som text, att klistra in i ett meddelande. */
export function CopyText({ text }: { text: string }) {
  return (
    <Button
      size="lg"
      variant="act"
      data-testid="copy-period"
      onClick={() => {
        navigator.clipboard.writeText(text).then(
          () => toastV2("Sammanställningen är kopierad", { tone: "success" }),
          () => toastV2("Kunde inte kopiera", { tone: "critical" }),
        );
      }}
    >
      Kopiera som text
    </Button>
  );
}
