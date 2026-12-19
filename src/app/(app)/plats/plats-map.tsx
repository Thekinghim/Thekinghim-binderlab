"use client";

import "maplibre-gl/dist/maplibre-gl.css";
import "./plats.css";

import type { GeoJSONSource, Map as MlMap, Marker } from "maplibre-gl";
import type * as MapLibre from "maplibre-gl";
import { useEffect, useRef, useState } from "react";

import { initials } from "@/server/plats/initials";
import type { PlatsPerson, PlatsStore } from "@/server/plats/store";

import { agoText, bounds, LIVE_MS, motionText, STALE_MS } from "./plats-model";

/** Ljus, lugn kartstil från OpenFreeMap (fri, även för företag; ingen nyckel). */
const STYLE = "https://tiles.openfreemap.org/styles/positron";
const HOME: [number, number] = [12.1, 57.75];

type Mods = typeof MapLibre;

function personHtml(p: PlatsPerson, now: number): HTMLElement {
  const el = document.createElement("div");
  update(el, p, now);
  return el;
}

function update(el: HTMLElement, p: PlatsPerson, now: number): void {
  const age = now - Date.parse(p.recordedAt);
  el.className = `pl-person ${p.me ? "pl-me" : "pl-other"}${age > STALE_MS ? " pl-stale" : ""}`;
  el.replaceChildren();
  if (age <= LIVE_MS) {
    const pulse = document.createElement("div");
    pulse.className = "pl-pulse";
    el.append(pulse);
  }
  if (p.headingDeg !== null) {
    const arrow = document.createElement("div");
    arrow.className = "pl-heading";
    arrow.style.transform = `rotate(${p.headingDeg}deg)`;
    el.append(arrow);
  }
  const avatar = document.createElement("div");
  avatar.className = "pl-avatar";
  avatar.textContent = initials(p.name);
  el.append(avatar);
  const label = document.createElement("div");
  label.className = "pl-label";
  label.textContent = p.me ? "Du" : (p.name.split(/\s+/)[0] ?? p.name);
  const small = document.createElement("small");
  small.textContent =
    motionText(p.speedKmh) && age <= LIVE_MS ? motionText(p.speedKmh)! : agoText(p.recordedAt, now);
  label.append(small);
  el.append(label);
}

/** Cirkel för noggrannheten (meter) som polygon. */
function circle(lng: number, lat: number, m: number): [number, number][] {
  const pts: [number, number][] = [];
  const dLat = m / 111_320;
  const dLng = m / (111_320 * Math.cos((lat * Math.PI) / 180));
  for (let i = 0; i <= 48; i++) {
    const a = (i / 48) * 2 * Math.PI;
    pts.push([lng + dLng * Math.cos(a), lat + dLat * Math.sin(a)]);
  }
  return pts;
}

/**
 * Kartan: MapLibre med OpenFreeMaps vektorkarta (mjuk zoom, nyp, rotera). Personerna som
 * runda märken med initialer, puls när platsen är färsk, pil åt färdriktningen och en ring
 * för noggrannheten; märkena glider mjukt till nya platser. Butikerna som små rutor.
 * `follow`: personen kartan följer (tryck i listan), null = visa alla.
 */
export function PlatsMap({
  people,
  stores,
  now,
  follow,
  onUnfollow,
}: {
  people: readonly PlatsPerson[];
  stores: readonly PlatsStore[];
  now: number;
  follow: string | null;
  onUnfollow: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const map = useRef<MlMap | null>(null);
  const lib = useRef<Mods | null>(null);
  const markers = useRef(new Map<string, { marker: Marker; el: HTMLElement; anim?: number }>());
  const storeMarkers = useRef<Marker[]>([]);
  const fitted = useRef(false);
  const [ready, setReady] = useState(false);
  const [failed, setFailed] = useState(false);
  const unfollow = useRef(onUnfollow);
  useEffect(() => {
    unfollow.current = onUnfollow;
  }, [onUnfollow]);

  // Kartan skapas en gång (biblioteket laddas bara på den här sidan).
  useEffect(() => {
    let cancelled = false;
    let instance: MlMap | null = null;
    const markerMap = markers.current;
    void import("maplibre-gl")
      .then((m) => {
        if (cancelled || !box.current) return;
        lib.current = m;
        instance = new m.Map({
          container: box.current,
          style: STYLE,
          center: HOME,
          zoom: 9,
          attributionControl: { compact: true },
          cooperativeGestures: false,
        });
        instance.addControl(new m.NavigationControl({ visualizePitch: false }), "top-right");
        instance.on("dragstart", () => unfollow.current());
        instance.on("load", () => {
          instance!.addSource("pl-acc", {
            type: "geojson",
            data: { type: "FeatureCollection", features: [] },
          });
          instance!.addLayer({
            id: "pl-acc-fill",
            type: "fill",
            source: "pl-acc",
            paint: { "fill-color": ["get", "color"], "fill-opacity": 0.12 },
          });
          instance!.addLayer({
            id: "pl-acc-line",
            type: "line",
            source: "pl-acc",
            paint: { "line-color": ["get", "color"], "line-opacity": 0.35, "line-width": 1 },
          });
          // Liten "i"-knapp för källorna i stället för en stor ruta över kartan.
          box.current
            ?.querySelector(".maplibregl-ctrl-attrib")
            ?.classList.remove("maplibregl-compact-show");
          map.current = instance;
          setReady(true);
        });
        instance.on("error", (e) => {
          if (!map.current && String((e as { error?: Error }).error?.message ?? "").length) {
            setFailed(true);
          }
        });
      })
      .catch(() => setFailed(true));
    return () => {
      cancelled = true;
      markerMap.clear();
      instance?.remove();
      map.current = null;
    };
  }, []);

  // Butikerna.
  useEffect(() => {
    const m = map.current;
    const ml = lib.current;
    if (!ready || !m || !ml) return;
    storeMarkers.current.forEach((x) => x.remove());
    storeMarkers.current = stores.map((s) => {
      const el = document.createElement("div");
      el.className = "pl-store";
      el.textContent = "▣";
      el.title = s.name;
      return new ml.Marker({ element: el })
        .setLngLat([s.lng, s.lat])
        .setPopup(new ml.Popup({ offset: 16, closeButton: false }).setText(s.name))
        .addTo(m);
    });
  }, [ready, stores]);

  // Personerna: nya märken, mjuk förflyttning, noggrannhetsringar.
  useEffect(() => {
    const m = map.current;
    const ml = lib.current;
    if (!ready || !m || !ml) return;
    const seen = new Set<string>();
    for (const p of people) {
      seen.add(p.userId);
      const to: [number, number] = [p.longitude, p.latitude];
      const have = markers.current.get(p.userId);
      if (!have) {
        const el = personHtml(p, now);
        const marker = new ml.Marker({ element: el, anchor: "top", offset: [0, -21] })
          .setLngLat(to)
          .addTo(m);
        markers.current.set(p.userId, { marker, el });
        continue;
      }
      update(have.el, p, now);
      const from = have.marker.getLngLat();
      if (have.anim) cancelAnimationFrame(have.anim);
      const start = performance.now();
      const step = (t: number) => {
        const k = Math.min(1, (t - start) / 1200);
        const e = 1 - (1 - k) ** 3;
        have.marker.setLngLat([
          from.lng + (to[0] - from.lng) * e,
          from.lat + (to[1] - from.lat) * e,
        ]);
        if (k < 1) have.anim = requestAnimationFrame(step);
      };
      have.anim = requestAnimationFrame(step);
    }
    for (const [id, x] of markers.current) {
      if (!seen.has(id)) {
        x.marker.remove();
        markers.current.delete(id);
      }
    }
    const src = m.getSource("pl-acc") as GeoJSONSource | undefined;
    src?.setData({
      type: "FeatureCollection",
      features: people
        .filter((p) => p.accuracyM !== null && p.accuracyM > 5 && p.accuracyM < 3000)
        .map((p) => ({
          type: "Feature" as const,
          properties: { color: p.me ? "#2563eb" : "#ea580c" },
          geometry: {
            type: "Polygon" as const,
            coordinates: [circle(p.longitude, p.latitude, p.accuracyM!)],
          },
        })),
    });

    // Följ en person, annars passa in alla första gången.
    const target = follow ? people.find((p) => p.userId === follow) : null;
    if (target) {
      m.easeTo({
        center: [target.longitude, target.latitude],
        zoom: Math.max(m.getZoom(), 14),
        duration: 1000,
      });
    } else if (!fitted.current) {
      const pts = people.length
        ? people.map((p) => ({ lat: p.latitude, lng: p.longitude }))
        : stores.map((s) => ({ lat: s.lat, lng: s.lng }));
      const b = bounds(pts);
      if (b) {
        fitted.current = true;
        if (pts.length === 1) m.jumpTo({ center: [pts[0]!.lng, pts[0]!.lat], zoom: 14 });
        else m.fitBounds(b, { padding: 70, maxZoom: 15, duration: 0 });
      }
    }
  }, [ready, people, stores, now, follow]);

  const fitAll = () => {
    const m = map.current;
    if (!m) return;
    onUnfollow();
    const pts = [
      ...people.map((p) => ({ lat: p.latitude, lng: p.longitude })),
      ...(people.length ? [] : stores.map((s) => ({ lat: s.lat, lng: s.lng }))),
    ];
    const b = bounds(pts);
    if (!b) return;
    if (pts.length === 1) m.easeTo({ center: [pts[0]!.lng, pts[0]!.lat], zoom: 14 });
    else m.fitBounds(b, { padding: 70, maxZoom: 15 });
  };

  return (
    <div className="pl-map" data-testid="plats-map">
      {/* Inline: maplibre-gl.css sätter position: relative på kartan och vinner över klasser. */}
      <div ref={box} style={{ position: "absolute", inset: 0 }} />
      {ready ? (
        <button type="button" className="pl-fit" onClick={fitAll}>
          Visa alla
        </button>
      ) : null}
      {failed ? (
        <div className="absolute inset-0 flex items-center justify-center p-6 text-center text-sm text-v2-mute">
          Kartan kunde inte laddas. Kontrollera uppkopplingen och ladda om sidan.
        </div>
      ) : null}
    </div>
  );
}
