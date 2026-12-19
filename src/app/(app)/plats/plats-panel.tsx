"use client";

import { useCallback, useEffect, useRef, useState, useTransition } from "react";

import { Button } from "@/components/v2/button";
import { Card, CardBody } from "@/components/v2/card";
import { useToast } from "@/components/ui/toast";
import type { PlatsView } from "@/server/plats/store";

import { loadPlatsAction, reportLocation, startSharing, stopSharing } from "./actions";
import { PlatsMap } from "./plats-map";
import { agoText, LIVE_MS, motionText, SHARING_EVENT, sharingKey } from "./plats-model";
import { ShortcutCard } from "./shortcut-card";

const OFFLINE = { ok: false as const, error: "Ingen kontakt med servern. Försök igen." };
const REFRESH_MS = 5_000;

const DENIED =
  "Binderlab fick inte läsa platsen. På iPhone: Inställningar → Integritet och säkerhet → " +
  "Platstjänster → Safari-webbplatser → Vid användning av appen. Ladda sedan om sidan.";

function readFlag(scope: string): boolean {
  try {
    return window.localStorage.getItem(sharingKey(scope)) === "1";
  } catch {
    return false;
  }
}

function writeFlag(scope: string, on: boolean): void {
  try {
    if (on) window.localStorage.setItem(sharingKey(scope), "1");
    else window.localStorage.removeItem(sharingKey(scope));
  } catch {}
}

function position(): Promise<GeolocationPosition> {
  return new Promise((resolve, reject) => {
    if (!("geolocation" in navigator)) return reject(new Error("no-geo"));
    navigator.geolocation.getCurrentPosition(resolve, reject, {
      enableHighAccuracy: true,
      maximumAge: 0,
      timeout: 20_000,
    });
  });
}

async function sendNow(pos: GeolocationPosition) {
  return reportLocation({
    lat: pos.coords.latitude,
    lng: pos.coords.longitude,
    accuracy: pos.coords.accuracy,
    heading: pos.coords.heading,
    speed: pos.coords.speed,
    at: pos.timestamp,
  }).catch(() => OFFLINE);
}

/**
 * "Var är vi": karta, lista och delningen. Båda måste godkänna: man ser de andra bara när man
 * själv har godkänt att dela. Läser om var 5:e sekund medan sidan visas.
 */
export function PlatsPanel({ initial, scope }: { initial: PlatsView; scope: string }) {
  const toast = useToast();
  const [view, setView] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const [now, setNow] = useState(() => Date.parse(initial.people[0]?.recordedAt ?? "") || 0);
  const [agreed, setAgreed] = useState(false);
  const [device, setDevice] = useState(false);
  const [follow, setFollow] = useState<string | null>(null);
  const [awake, setAwake] = useState(false);
  const lock = useRef<WakeLockSentinel | null>(null);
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
    // eslint-disable-next-line react-hooks/set-state-in-effect -- läser webbläsarens lagring efter hydrering
    setDevice(readFlag(scope) || initial.sharing);
    setNow(Date.now());
    const id = window.setInterval(refresh, REFRESH_MS);
    const onVisible = () => void refresh();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh, scope, initial.sharing]);

  // Skärmen tänd (t.ex. i bilhållaren): låset släpps när sidan döljs, tas igen när den visas.
  useEffect(() => {
    if (!awake) return;
    let alive = true;
    const take = async () => {
      try {
        if (alive && document.visibilityState === "visible" && "wakeLock" in navigator) {
          lock.current = await navigator.wakeLock.request("screen");
        }
      } catch {
        // Webbläsaren tillåter det inte just nu.
      }
    };
    void take();
    const onVisible = () => void take();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange", onVisible);
      void lock.current?.release().catch(() => {});
      lock.current = null;
    };
  }, [awake]);

  /** Godkänn och dela: först webbläsarens fråga om platsen, sedan godkännandet. */
  const start = () =>
    startTransition(async () => {
      setError(null);
      let pos: GeolocationPosition;
      try {
        pos = await position();
      } catch {
        return setError(DENIED);
      }
      if (!view.sharing) {
        const r = await startSharing({ consent: true }).catch(() => OFFLINE);
        if (!r.ok) return setError(r.error);
      }
      writeFlag(scope, true);
      window.dispatchEvent(new Event(SHARING_EVENT));
      setDevice(true);
      await sendNow(pos);
      await refresh();
      toast({ title: "Du delar din plats", tone: "ok" });
    });

  const stop = () =>
    startTransition(async () => {
      setError(null);
      const r = await stopSharing().catch(() => OFFLINE);
      if (!r.ok) return setError(r.error);
      writeFlag(scope, false);
      setDevice(false);
      setAwake(false);
      setView(r.data);
      toast({ title: "Du delar inte längre din plats", tone: "ok" });
    });

  const others = view.people.filter((p) => !p.me);
  const me = view.people.find((p) => p.me) ?? null;
  const waiting = view.others.filter((o) => !o.sharing);

  return (
    <div className="v2-stack">
      {view.sharing ? (
        <Card>
          <CardBody>
            <PlatsMap
              people={view.people}
              stores={view.stores}
              now={now}
              follow={follow}
              onUnfollow={() => setFollow(null)}
            />
            <ul className="divide-black/5 mt-3 flex flex-col divide-y" data-testid="plats-people">
              {[...others, ...(me ? [me] : [])].map((p) => {
                const live = now - Date.parse(p.recordedAt) <= LIVE_MS;
                const motion = live ? motionText(p.speedKmh) : null;
                return (
                  <li key={p.userId} className="flex items-center justify-between gap-3 py-2.5">
                    <button
                      type="button"
                      className="min-w-0 text-left"
                      onClick={() => setFollow(p.userId)}
                    >
                      <div className="font-semibold">
                        <span className={live ? "pl-live-dot" : "pl-off-dot"} aria-hidden />
                        {p.me ? "Du" : p.name}
                        {follow === p.userId ? " · följer" : ""}
                      </div>
                      <div className="text-sm text-v2-mute">
                        {live ? "Live" : agoText(p.recordedAt, now)}
                        {motion ? ` · ${motion}` : ""}
                        {p.accuracyM !== null ? ` · ±${p.accuracyM} m` : ""}
                      </div>
                    </button>
                    {!p.me ? (
                      <a
                        className="shrink-0 text-sm font-semibold underline"
                        href={`https://maps.apple.com/?daddr=${p.latitude},${p.longitude}`}
                        target="_blank"
                        rel="noreferrer"
                      >
                        Åk dit
                      </a>
                    ) : null}
                  </li>
                );
              })}
              {waiting.map((o) => (
                <li key={o.userId} className="py-2.5">
                  <div className="font-semibold">
                    <span className="pl-off-dot" aria-hidden />
                    {o.name}
                  </div>
                  <div className="text-sm text-v2-mute">
                    Har inte godkänt än. Du ser {o.name.split(/\s+/)[0]} när hen har godkänt på sin
                    telefon.
                  </div>
                </li>
              ))}
            </ul>
          </CardBody>
        </Card>
      ) : null}

      <Card title={view.sharing ? "Du delar din plats" : "Dela er plats med varandra"}>
        <CardBody>
          {view.sharing ? (
            <div className="flex flex-col gap-3">
              {device ? (
                <p>
                  Klart. Din plats skickas automatiskt varje gång Binderlab är öppet, på alla sidor
                  och på alla dina telefoner. Vill du synas även när Binderlab är stängt: se kortet
                  nedan (iPhone, en gång).
                </p>
              ) : (
                <p>
                  Du har godkänt, men den här telefonen skickar inte din plats än. Tryck på{" "}
                  <b>Dela från den här telefonen</b>.
                </p>
              )}
              <div className="flex flex-wrap gap-2">
                {device ? (
                  <Button touch onClick={() => setAwake((a) => !a)}>
                    {awake ? "Skärmen hålls tänd ✓" : "Håll skärmen tänd"}
                  </Button>
                ) : (
                  <Button variant="act" touch onClick={start} pending={pending}>
                    Dela från den här telefonen
                  </Button>
                )}
                <Button touch onClick={stop} pending={pending}>
                  Sluta dela
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-3" data-testid="plats-consent">
              <p>
                Ni ser varandra på en karta, direkt i Binderlab. Ingen annan app behövs. Båda måste
                godkänna: du ser de andra först när du själv delar.
              </p>
              {view.others.length > 0 ? (
                <ul className="text-sm">
                  {view.others.map((o) => (
                    <li key={o.userId}>
                      <span className={o.sharing ? "pl-live-dot" : "pl-off-dot"} aria-hidden />
                      {o.name}: {o.sharing ? "har godkänt" : "har inte godkänt än"}
                    </li>
                  ))}
                </ul>
              ) : null}
              <label className="rounded-xl border-black/10 flex items-start gap-3 border p-3">
                <input
                  type="checkbox"
                  className="mt-1 size-5 shrink-0"
                  checked={agreed}
                  onChange={(e) => setAgreed(e.target.checked)}
                />
                <span>{view.consent}</span>
              </label>
              <div>
                <Button variant="act" touch onClick={start} pending={pending} disabled={!agreed}>
                  Godkänn och dela min plats
                </Button>
              </div>
              <p className="text-sm text-v2-mute">
                Telefonen frågar om Binderlab får använda platsen: svara Tillåt.
              </p>
            </div>
          )}
          {error ? (
            <p className="text-red-600 mt-2 text-sm" role="alert">
              {error}
            </p>
          ) : null}
        </CardBody>
      </Card>
      {view.sharing ? <ShortcutCard status={view.shortcut} now={now} /> : null}
    </div>
  );
}
