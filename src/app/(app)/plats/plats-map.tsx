"use client";

import { useEffect, useMemo, useRef, useState, type PointerEvent } from "react";

import { initials } from "@/server/plats/initials";
import type { PlatsPerson, PlatsStore } from "@/server/plats/store";

import { MAX_ZOOM, MIN_ZOOM, STALE_MS, TILE, fitView, project } from "./plats-model";

const HEIGHT = 380;

/**
 * Enkel karta utan kartbibliotek: OpenStreetMaps rutor, personerna som runda märken med
 * initialer och butikerna som små prickar. Dra för att flytta, + och − för att zooma,
 * "Visa alla" för att passa in alla igen.
 */
export function PlatsMap({
  people,
  stores,
  now,
}: {
  people: readonly PlatsPerson[];
  stores: readonly PlatsStore[];
  /** Klockan när platserna lästes (för bleka, gamla platser). */
  now: number;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(600);
  const [view, setView] = useState<{ zoom: number; cx: number; cy: number } | null>(null);
  const drag = useRef<{ x: number; y: number; cx: number; cy: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth || 600));
    ro.observe(el);
    setWidth(el.clientWidth || 600);
    return () => ro.disconnect();
  }, []);

  const focus = useMemo(() => {
    const pts = people.map((p) => ({ lat: p.latitude, lng: p.longitude }));
    return pts.length > 0 ? pts : stores.map((s) => ({ lat: s.lat, lng: s.lng }));
  }, [people, stores]);

  const fitted = useMemo(() => {
    const f = fitView(focus, width, HEIGHT);
    const c = project(f.center, f.zoom);
    return { zoom: f.zoom, cx: c.x, cy: c.y };
  }, [focus, width]);

  const v = view ?? fitted;

  const setZoom = (dz: number) => {
    const zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, v.zoom + dz));
    const f = 2 ** (zoom - v.zoom);
    setView({ zoom, cx: v.cx * f, cy: v.cy * f });
  };

  const onDown = (e: PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest("button,a")) return;
    drag.current = { x: e.clientX, y: e.clientY, cx: v.cx, cy: v.cy };
    setDragging(true);
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    setView({ zoom: v.zoom, cx: d.cx - (e.clientX - d.x), cy: d.cy - (e.clientY - d.y) });
  };
  const onUp = () => {
    drag.current = null;
    setDragging(false);
  };

  const left = v.cx - width / 2;
  const top = v.cy - HEIGHT / 2;
  const n = 2 ** v.zoom;
  const tiles: { key: string; x: number; y: number; src: string }[] = [];
  for (let tx = Math.floor(left / TILE); tx <= Math.floor((left + width) / TILE); tx++) {
    for (let ty = Math.floor(top / TILE); ty <= Math.floor((top + HEIGHT) / TILE); ty++) {
      if (ty < 0 || ty >= n) continue;
      const wx = ((tx % n) + n) % n;
      tiles.push({
        key: `${v.zoom}/${tx}/${ty}`,
        x: tx * TILE - left,
        y: ty * TILE - top,
        src: `https://tile.openstreetmap.org/${v.zoom}/${wx}/${ty}.png`,
      });
    }
  }

  const at = (lat: number, lng: number) => {
    const p = project({ lat, lng }, v.zoom);
    return { x: p.x - left, y: p.y - top };
  };

  return (
    <div
      ref={box}
      data-testid="plats-map"
      className="rounded-xl relative w-full touch-none overflow-hidden bg-[#e8e4dc] select-none"
      style={{ height: HEIGHT, cursor: dragging ? "grabbing" : "grab" }}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={onUp}
    >
      {tiles.map((t) => (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          key={t.key}
          src={t.src}
          alt=""
          width={TILE}
          height={TILE}
          draggable={false}
          referrerPolicy="strict-origin-when-cross-origin"
          className="pointer-events-none absolute max-w-none"
          style={{ left: t.x, top: t.y }}
        />
      ))}
      {stores.map((s, i) => {
        const p = at(s.lat, s.lng);
        return (
          <div
            key={`s${i}`}
            title={s.name}
            className="border-white bg-neutral-700 shadow absolute size-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2"
            style={{ left: p.x, top: p.y }}
          />
        );
      })}
      {people.map((person) => {
        const p = at(person.latitude, person.longitude);
        const stale = now - Date.parse(person.recordedAt) > STALE_MS;
        return (
          <div
            key={person.userId}
            className="absolute flex -translate-x-1/2 -translate-y-1/2 flex-col items-center"
            style={{ left: p.x, top: p.y, opacity: stale ? 0.55 : 1 }}
          >
            <div
              className={`border-white text-white shadow-lg flex size-10 items-center justify-center rounded-full border-[3px] text-sm font-bold ${
                person.me ? "bg-blue-600" : "bg-orange-500"
              }`}
            >
              {initials(person.name)}
            </div>
            <div className="rounded bg-white/90 text-neutral-900 shadow mt-1 px-1.5 text-xs font-semibold">
              {person.me ? "Du" : person.name.split(/\s+/)[0]}
            </div>
          </div>
        );
      })}
      <div className="absolute top-2 right-2 flex flex-col gap-1">
        <button
          type="button"
          aria-label="Zooma in"
          className="rounded-lg bg-white text-neutral-900 shadow size-9 text-lg font-bold"
          onClick={() => setZoom(1)}
        >
          +
        </button>
        <button
          type="button"
          aria-label="Zooma ut"
          className="rounded-lg bg-white text-neutral-900 shadow size-9 text-lg font-bold"
          onClick={() => setZoom(-1)}
        >
          −
        </button>
      </div>
      {view ? (
        <button
          type="button"
          className="rounded-lg bg-white text-neutral-900 shadow absolute top-2 left-2 px-2.5 py-1.5 text-sm font-semibold"
          onClick={() => setView(null)}
        >
          Visa alla
        </button>
      ) : null}
      <a
        href="https://www.openstreetmap.org/copyright"
        target="_blank"
        rel="noreferrer"
        className="bg-white/80 text-neutral-700 absolute right-0 bottom-0 px-1 text-[10px]"
      >
        © OpenStreetMap
      </a>
    </div>
  );
}
