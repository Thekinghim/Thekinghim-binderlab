"use client";

/**
 * "Fråga assistenten …" på Hem: en rad som öppnar chatten (helskärm på telefonen, panelen på
 * datorn) och tre förslag som skickas direkt, med Hem som sammanhang. Ingenting för en roll
 * utan assistent. Förslagen följer rollen (påfyllaren får bara lagerfrågor, inga belopp).
 */

import { Sparkle, useAssistantPanel } from "@/components/assistant/panel-context";
import type { Role } from "@/components/shell/nav";
import { pageContextFromUrl, suggestionsFor } from "@/server/assistant/page-context";

export function HemAskRow({ role }: { role: Role }) {
  const panel = useAssistantPanel();
  if (!panel) return null;
  const chips = suggestionsFor(pageContextFromUrl("/", ""), role);
  return (
    <section className="o-ask" aria-label="Fråga assistenten">
      <button type="button" className="ask-open" onClick={() => panel.open()}>
        <span className="ask-ico" aria-hidden="true">
          <Sparkle size={15} />
        </span>
        <span className="ask-t">Fråga assistenten …</span>
      </button>
      {chips.length > 0 ? (
        <ul className="ask-chips" aria-label="Förslag">
          {chips.map((c) => (
            <li key={c}>
              <button type="button" onClick={() => panel.open(c, { send: true })}>
                {c}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
