"use client";

import { useEffect, useState } from "react";

import { BRIEF_OPEN_EVENT, BRIEF_SETTLED_EVENT } from "./once";

import "./button.css";

/** Längst så här länge visar knappen att den laddar (rutans kod kom aldrig, t.ex. offline). */
const BUSY_MAX_MS = 20_000;

/**
 * "Dagens brief" i Hems sidhuvud: öppnar rutan igen (DailyBrief i skalet lyssnar). Visar att
 * den laddar tills rutan öppnats, med korten eller ett besked om att inget fanns eller att
 * hämtningen misslyckades.
 */
export function BriefButton() {
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const stop = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      setBusy(false);
    };
    // Även "Försök igen" i rutan skickar händelsen: knappen laddar då också.
    const start = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(stop, BUSY_MAX_MS);
      setBusy(true);
    };
    window.addEventListener(BRIEF_OPEN_EVENT, start);
    window.addEventListener(BRIEF_SETTLED_EVENT, stop);
    return () => {
      if (timer) clearTimeout(timer);
      window.removeEventListener(BRIEF_OPEN_EVENT, start);
      window.removeEventListener(BRIEF_SETTLED_EVENT, stop);
    };
  }, []);

  return (
    <button
      type="button"
      className="v2-btn quiet bf-open"
      aria-label="Dagens brief"
      aria-busy={busy || undefined}
      title="Dagens brief"
      onClick={() => {
        if (!busy) window.dispatchEvent(new Event(BRIEF_OPEN_EVENT));
      }}
    >
      <svg
        width="17"
        height="17"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        {busy ? (
          <path className="bf-open-spin" d="M12 4a8 8 0 1 0 8 8" />
        ) : (
          <>
            <rect x="4" y="5" width="16" height="14" rx="3" />
            <path d="M8 10h8M8 14h5" />
          </>
        )}
      </svg>
      <span className="bf-open-label">Dagens brief</span>
    </button>
  );
}
