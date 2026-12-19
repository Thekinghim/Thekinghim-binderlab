"use client";

import { useCallback, useEffect, useRef, useState, useTransition } from "react";

import { useToast } from "@/components/ui/toast";
import { Button } from "@/components/v2/button";
import { Card, CardBody } from "@/components/v2/card";
import type { PlatsView } from "@/server/plats/store";

import { loadPlatsAction, startSharing, stopSharing } from "./actions";
import { PlatsMap } from "./plats-map";
import { agoText } from "./plats-model";

const OFFLINE = { ok: false as const, error: "Ingen kontakt med servern. Försök igen." };
const REFRESH_MS = 15_000;

const IOS_APP = "https://apps.apple.com/app/owntracks/id692424691";
const ANDROID_APP = "https://play.google.com/store/apps/details?id=org.owntracks.android";

/** Kartan, listan och knapparna för att börja och sluta dela. Läser om var 15:e sekund. */
export function PlatsPanel({ initial }: { initial: PlatsView }) {
  const toast = useToast();
  const [view, setView] = useState(initial);
  const [link, setLink] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const [now, setNow] = useState(() => Date.now());
  const busy = useRef(false);

  const refresh = useCallback(async () => {
    if (busy.current || document.visibilityState !== "visible") return;
    busy.current = true;
    try {
      const r = await loadPlatsAction().catch(() => OFFLINE);
      if (r.ok) setView(r.data);
      setNow(Date.now());
    } finally {
      busy.current = false;
    }
  }, []);

  useEffect(() => {
    const id = window.setInterval(refresh, REFRESH_MS);
    const onVisible = () => void refresh();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh]);

  const start = () =>
    startTransition(async () => {
      setError(null);
      const r = await startSharing().catch(() => OFFLINE);
      if (!r.ok) return setError(r.error);
      setLink(r.data.link);
      setView(r.data.view);
    });

  const stop = () =>
    startTransition(async () => {
      setError(null);
      const r = await stopSharing().catch(() => OFFLINE);
      if (!r.ok) return setError(r.error);
      setLink(null);
      setView(r.data);
      toast({ title: "Du delar inte längre din plats", tone: "ok" });
    });

  const others = view.people.filter((p) => !p.me);
  const me = view.people.find((p) => p.me) ?? null;

  return (
    <div className="v2-stack">
      <Card>
        <CardBody>
          <PlatsMap people={view.people} stores={view.stores} now={now} />
          <ul className="mt-3 flex flex-col gap-2" data-testid="plats-people">
            {view.people.length === 0 ? (
              <li className="text-v2-mute">Ingen delar sin plats än.</li>
            ) : null}
            {[...(me ? [me] : []), ...others].map((p) => (
              <li key={p.userId} className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-semibold">
                    {p.name}
                    {p.me ? " (du)" : ""}
                  </div>
                  <div className="text-sm text-v2-mute">
                    {agoText(p.recordedAt, now)}
                    {p.batteryPct !== null ? ` · batteri ${p.batteryPct} %` : ""}
                  </div>
                </div>
                <a
                  className="shrink-0 text-sm font-semibold underline"
                  href={`https://maps.apple.com/?daddr=${p.latitude},${p.longitude}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  Vägbeskrivning
                </a>
              </li>
            ))}
          </ul>
        </CardBody>
      </Card>

      <Card title={view.sharing ? "Du delar din plats" : "Dela din plats"}>
        <CardBody>
          {link ? (
            <div className="flex flex-col gap-3" data-testid="plats-setup">
              <ol className="flex list-decimal flex-col gap-1.5 pl-5">
                <li>
                  Hämta den gratis appen <b>OwnTracks</b>:{" "}
                  <a className="underline" href={IOS_APP} target="_blank" rel="noreferrer">
                    iPhone
                  </a>{" "}
                  eller{" "}
                  <a className="underline" href={ANDROID_APP} target="_blank" rel="noreferrer">
                    Android
                  </a>
                  .
                </li>
                <li>
                  Öppna den en gång och svara <b>Tillåt</b> på frågorna. Välj <b>Tillåt alltid</b>{" "}
                  för plats (iPhone: Inställningar → OwnTracks → Plats → Alltid).
                </li>
                <li>
                  Kom tillbaka hit på telefonen och tryck på knappen nedan. Svara <b>Importera</b> i
                  OwnTracks.
                </li>
              </ol>
              <div>
                <a href={link} className="v2-btn act lg touch" data-testid="plats-link">
                  Ställ in OwnTracks
                </a>
              </div>
              <p className="text-sm text-v2-mute">
                Knappen innehåller din personliga nyckel och visas bara nu. Tryck på den på
                telefonen som ska dela platsen.
              </p>
            </div>
          ) : view.sharing ? (
            <div className="flex flex-col gap-3">
              <p>
                {view.lastSeenAt
                  ? `Telefonen skickade din plats ${agoText(view.lastSeenAt, now)}.`
                  : "Väntar på att telefonen skickar din plats. Öppna OwnTracks en gång."}
              </p>
              <div className="flex flex-wrap gap-2">
                <Button touch onClick={start} pending={pending}>
                  Ställ in en ny telefon
                </Button>
                <Button touch onClick={stop} pending={pending}>
                  Sluta dela
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              <p>
                Telefonen skickar din plats med den gratis appen OwnTracks, även när den är låst.
                Bara ni som är ägare eller admin ser den, och bara den senaste platsen sparas.
              </p>
              <div>
                <Button variant="act" touch onClick={start} pending={pending}>
                  Börja dela min plats
                </Button>
              </div>
            </div>
          )}
          {error ? (
            <p className="text-red-600 mt-2 text-sm" role="alert">
              {error}
            </p>
          ) : null}
        </CardBody>
      </Card>
    </div>
  );
}
