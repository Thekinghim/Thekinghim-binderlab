"use client";

import Link from "next/link";

import { useAssistantPanel } from "@/components/assistant/assistant-panel";
import { routesForRole } from "@/components/shell/nav";
import { syncHref } from "@/components/shell/side-nav";
import { syncLabel, syncStamp } from "@/components/shell/sync-stamp";
import { StatusGlyph } from "@/components/ui/status-tag";

import { PeriodSegment } from "../period-segment";
import { useV2Shell } from "./shell-context";

/**
 * Senaste kontakten med automater med Egen app. Ensam (also utelämnad): stämpeln är automatens
 * kontakt (Styrning, Tema). Med also: Awish-stämpeln med automaternas kontakt efter (Att göra).
 */
export interface DeviceContact {
  readonly at: string | null;
  readonly also?: boolean;
}

/**
 * "Uppdaterad 10:43" (senaste hämtningen från Awish, i organisationens tidszon), "Uppdaterad
 * i går 23:10" när den inte är från i dag. Gammal data och fel bär ton och glyf: "Gammal data
 * · hämtat 14:10", "Awish svarar inte · senast 14:10" (samma text som Mer och sidomenyn).
 * Döljs på telefonen, där SyncChip står under rubriken i stället.
 */
export function UpdatedAt({ contact }: { contact?: DeviceContact }) {
  const shell = useV2Shell();
  if (!shell) return null;
  const now = new Date();
  const deviceStamp = contact?.at ? syncStamp(contact.at, now, shell.timeZone) : null;
  // En sida om en automat med Egen app: automatens senaste kontakt, inte Awish-hämtningen.
  if (contact && !contact.also) {
    return (
      <span className="upd" data-testid="uppdaterad">
        {deviceStamp ? `Uppdaterad ${deviceStamp}` : "Automaten inte hörd än"}
      </span>
    );
  }
  const label = syncLabel(shell.syncState, shell.syncedAt, now, shell.timeZone);
  if (!label.problem) {
    const stamp = shell.syncedAt ? syncStamp(shell.syncedAt, now, shell.timeZone) : null;
    if (!stamp && !deviceStamp) return null;
    return (
      <span className="upd" data-testid="uppdaterad">
        {stamp ? `Uppdaterad ${stamp}` : null}
        {stamp && deviceStamp ? " · " : null}
        {deviceStamp ? `${stamp ? "automater" : "Automater"} ${deviceStamp}` : null}
      </span>
    );
  }
  return (
    <span className="upd" data-tone={label.tone} role="status">
      <StatusGlyph status={label.tone === "critical" ? "critical" : "warning"} size={6} />
      {label.text}
    </span>
  );
}

/**
 * Chipet under rubriken på telefonen när datan är gammal eller Awish svarar fel, så att det
 * syns utan att öppna Mer. Länkar till Datakällor för roller som ser den. Ingenting när allt
 * fungerar (och på datorn, där UpdatedAt säger samma sak).
 */
export function SyncChip() {
  const shell = useV2Shell();
  if (!shell) return null;
  const label = syncLabel(shell.syncState, shell.syncedAt, new Date(), shell.timeZone);
  if (!label.problem) return null;
  const href = syncHref(shell.role);
  const body = (
    <>
      <StatusGlyph status={label.tone === "critical" ? "critical" : "warning"} size={6} />
      <span>{label.text}</span>
    </>
  );
  return (
    <div className="v2-syncchip" data-tone={label.tone} role="status">
      {href ? (
        <Link href={href} prefetch={false}>
          {body}
          <span className="sr-only">, öppna Datakällor</span>
        </Link>
      ) : (
        <span>{body}</span>
      )}
    </div>
  );
}

const ICON = {
  search: "M10.5 17.5a7 7 0 1 1 0-14 7 7 0 0 1 0 14zM20 20l-4.5-4.5",
  spark: "M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z",
};

/** Sök (öppnar kommandomenyn), Assistenten och periodvalet, till höger i sidhuvudet. */
export function HeaderTools({
  period = false,
  contact,
}: {
  period?: boolean;
  contact?: DeviceContact;
}) {
  const shell = useV2Shell();
  const assistant = useAssistantPanel();
  const hasAssistant = shell ? routesForRole(shell.role).some((r) => r.id === "assistent") : false;
  return (
    <div className="tools">
      <UpdatedAt contact={contact} />
      {hasAssistant && assistant ? (
        <button
          type="button"
          className="v2-btn ico quiet"
          aria-label="Fråga assistenten"
          title="Fråga assistenten"
          onClick={() => assistant.open()}
        >
          <svg
            width="17"
            height="17"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d={ICON.spark} />
          </svg>
        </button>
      ) : null}
      {shell ? (
        <button
          type="button"
          className="v2-btn ico quiet"
          aria-label="Sök"
          title="Sök · Ctrl K"
          onClick={shell.openCommand}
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
            <path d={ICON.search} />
          </svg>
        </button>
      ) : null}
      {period ? <PeriodSegment /> : null}
    </div>
  );
}
