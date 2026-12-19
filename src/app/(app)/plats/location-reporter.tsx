"use client";

import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";

import { Button } from "@/components/v2/button";

import { loadPlatsAction, reportLocation, startSharing, stopSharing } from "./actions";
import { askedKey, distanceM, SHARING_EVENT, sharingKey, shouldSend } from "./plats-model";

type Ask = { consent: string; names: string; sharing: boolean };

/**
 * Skickar telefonens plats medan Binderlab är öppet, på alla sidor, helt automatiskt: har
 * personen godkänt att dela (sparat på servern) börjar varje telefon där hen är inloggad
 * skicka direkt. Har hen inte godkänt visas en gång en fråga längst ned (ett tryck).
 * Ingen annan app: webbläsarens Geolocation API. Säger servern att personen inte delar
 * slutar den.
 */
export function LocationReporter({ scope }: { scope: string }) {
  const [on, setOn] = useState(false);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [busy, setBusy] = useState(false);
  const pathname = usePathname();

  // /plats säger till när man börjar dela där (då startar sändningen direkt).
  useEffect(() => {
    const onStart = () => {
      setAsk(null);
      setOn(true);
    };
    window.addEventListener(SHARING_EVENT, onStart);
    return () => window.removeEventListener(SHARING_EVENT, onStart);
  }, []);

  // Delar personen? Fråga servern en gång per sidladdning (lokal flagga = snabbstart).
  useEffect(() => {
    if (!scope || typeof navigator === "undefined" || !("geolocation" in navigator)) return;
    let alive = true;
    let flag = false;
    try {
      flag = window.localStorage.getItem(sharingKey(scope)) === "1";
    } catch {}
    if (flag) queueMicrotask(() => alive && setOn(true));
    void loadPlatsAction()
      .then((r) => {
        if (!alive || !r.ok) return;
        let asked = false;
        try {
          asked = window.localStorage.getItem(askedKey(scope)) === "1";
        } catch {}
        const names = r.data.others.map((o) => o.name).join(" och ");
        if (r.data.sharing) {
          try {
            window.localStorage.setItem(sharingKey(scope), "1");
          } catch {}
          setOn(true);
          // Påslaget utan att man själv tryckte (t.ex. godkänt muntligt): säg det en gång.
          if (!asked && names) setAsk({ consent: r.data.consent, names, sharing: true });
          return;
        }
        try {
          window.localStorage.removeItem(sharingKey(scope));
        } catch {}
        setOn(false);
        if (!asked && names) setAsk({ consent: r.data.consent, names, sharing: false });
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [scope]);

  useEffect(() => {
    if (!on) return;
    let last: { lat: number; lng: number; at: number } | null = null;
    let sending = false;
    let stopped = false;

    const send = async (pos: GeolocationPosition, force = false) => {
      if (stopped || sending) return;
      const here = { lat: pos.coords.latitude, lng: pos.coords.longitude, at: Date.now() };
      const moved = last ? distanceM(last, here) : Infinity;
      if (!force && !shouldSend(last ? here.at - last.at : Infinity, moved, pos.coords.speed)) {
        return;
      }
      sending = true;
      try {
        const r = await reportLocation({
          lat: here.lat,
          lng: here.lng,
          accuracy: pos.coords.accuracy,
          heading: pos.coords.heading,
          speed: pos.coords.speed,
          at: pos.timestamp,
        });
        last = here;
        if (r.ok && !r.data.sharing) {
          stopped = true;
          try {
            window.localStorage.removeItem(sharingKey(scope));
          } catch {}
          navigator.geolocation.clearWatch(watch);
          setOn(false);
        }
      } catch {
        // Ingen kontakt just nu: nästa plats försöker igen.
      } finally {
        sending = false;
      }
    };

    const watch = navigator.geolocation.watchPosition(
      (pos) => void send(pos),
      () => {},
      { enableHighAccuracy: true, maximumAge: 5_000, timeout: 30_000 },
    );
    // Direkt när sidan visas igen (telefonen låstes upp, appen öppnades).
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      navigator.geolocation.getCurrentPosition(
        (pos) => void send(pos, true),
        () => {},
        { enableHighAccuracy: true, maximumAge: 10_000, timeout: 20_000 },
      );
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      navigator.geolocation.clearWatch(watch);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [on, scope]);

  if (!ask || pathname === "/plats") return null;

  const close = () => {
    try {
      window.localStorage.setItem(askedKey(scope), "1");
    } catch {}
    setAsk(null);
  };
  const yes = async () => {
    setBusy(true);
    const r = await startSharing({ consent: true }).catch(() => null);
    setBusy(false);
    if (!r?.ok) return;
    try {
      window.localStorage.setItem(sharingKey(scope), "1");
    } catch {}
    close();
    setOn(true);
  };

  const stop = async () => {
    setBusy(true);
    const r = await stopSharing().catch(() => null);
    setBusy(false);
    if (!r?.ok) return;
    try {
      window.localStorage.removeItem(sharingKey(scope));
    } catch {}
    setOn(false);
    close();
  };

  if (ask.sharing) {
    return (
      <div
        role="dialog"
        aria-label="Du delar din plats"
        className="rounded-2xl border-black/10 bg-white shadow-xl fixed inset-x-3 bottom-[calc(env(safe-area-inset-bottom)+5rem)] z-50 mx-auto max-w-md border p-4"
      >
        <p className="font-semibold">Ni ser varandra på kartan</p>
        <p className="mt-1 text-sm">
          Du och {ask.names} har godkänt att dela plats. Din plats skickas automatiskt när Binderlab
          är öppet. Se kartan under Mer → Var är vi.
        </p>
        <div className="mt-3 flex gap-2">
          <Button variant="act" touch onClick={close}>
            OK
          </Button>
          <Button touch onClick={() => void stop()} pending={busy}>
            Sluta dela
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div
      role="dialog"
      aria-label="Dela din plats"
      className="rounded-2xl border-black/10 bg-white shadow-xl fixed inset-x-3 bottom-[calc(env(safe-area-inset-bottom)+5rem)] z-50 mx-auto max-w-md border p-4"
    >
      <p className="font-semibold">Se varandra på kartan?</p>
      <p className="mt-1 text-sm">
        Dela din plats med {ask.names}. Du ser dem när de också har godkänt.
      </p>
      <p className="mt-2 text-xs text-v2-mute">{ask.consent}</p>
      <div className="mt-3 flex gap-2">
        <Button variant="act" touch onClick={() => void yes()} pending={busy}>
          Godkänn
        </Button>
        <Button touch onClick={close}>
          Inte nu
        </Button>
      </div>
    </div>
  );
}
