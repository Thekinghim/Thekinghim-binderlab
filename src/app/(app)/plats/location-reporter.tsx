"use client";

import { useEffect } from "react";

import { reportLocation } from "./actions";
import { distanceM, sharingKey, shouldSend } from "./plats-model";

/**
 * Skickar telefonens plats medan Binderlab är öppet, på alla sidor, för den som har godkänt
 * att dela på den här telefonen (sharingKey i localStorage, sätts på /plats). Ingen annan
 * app: webbläsarens Geolocation API. Säger servern att personen inte delar slutar den.
 */
export function LocationReporter({ scope }: { scope: string }) {
  useEffect(() => {
    if (!scope || typeof navigator === "undefined" || !("geolocation" in navigator)) return;
    let on = false;
    try {
      on = window.localStorage.getItem(sharingKey(scope)) === "1";
    } catch {
      on = false;
    }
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
  }, [scope]);
  return null;
}
