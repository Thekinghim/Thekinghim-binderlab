"use client";

import { useRef, useState } from "react";

import { Button } from "@/components/v2/button";
import type { Area, Areas } from "@/server/kamera/smart-model";

const MIN = 0.05;
const LABEL = { screen: "Skärmen", glass: "Glaset" } as const;
type Name = keyof typeof LABEL;

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));

/** Flyttar eller drar i hörnet; rutan stannar alltid i bilden. */
export function moveArea(a: Area, dx: number, dy: number, corner: boolean): Area {
  return corner
    ? { ...a, w: clamp(a.w + dx, MIN, 1 - a.x), h: clamp(a.h + dy, MIN, 1 - a.y) }
    : { ...a, x: clamp(a.x + dx, 0, 1 - a.w), y: clamp(a.y + dy, 0, 1 - a.h) };
}

/** Dra rutorna så att de ligger över skärmen och glaset. */
export function AreaEditor({
  image,
  start,
  busy,
  onSave,
  onNew,
  onCancel,
}: {
  image: string;
  start: Areas;
  busy: boolean;
  onSave: (areas: Areas) => void;
  onNew: () => void;
  onCancel: () => void;
}) {
  const [areas, setAreas] = useState(start);
  const box = useRef<HTMLDivElement>(null);
  const drag = useRef<{ name: Name; corner: boolean; x: number; y: number } | null>(null);
  const move = (name: Name, dx: number, dy: number, corner: boolean) =>
    setAreas((v) => ({ ...v, [name]: moveArea(v[name], dx, dy, corner) }));

  return (
    <div className="cam-areas">
      <h3>Så här ska det se ut</h3>
      <p>
        Dra rutorna så att de ligger över <b>skärmen</b> och <b>glaset</b>. Dra i hörnet för att
        ändra storlek. Ser allt bra ut på bilden? Då sparar du.
      </p>
      <div
        ref={box}
        className="cam-pic"
        onPointerMove={(e) => {
          const d = drag.current;
          const r = box.current?.getBoundingClientRect();
          if (!d || !r) return;
          move(d.name, (e.clientX - d.x) / r.width, (e.clientY - d.y) / r.height, d.corner);
          drag.current = { ...d, x: e.clientX, y: e.clientY };
        }}
        onPointerUp={() => (drag.current = null)}
        onPointerCancel={() => (drag.current = null)}
      >
        {/* eslint-disable-next-line @next/next/no-img-element -- bilden finns bara här, inte som fil */}
        <img src={image} alt="Bilden från kameran just nu" draggable={false} />
        {(["glass", "screen"] as const).map((name) => {
          const a = areas[name];
          return (
            <div
              key={name}
              className="cam-area"
              data-area={name}
              data-over={a.y > 0.1 || undefined}
              role="group"
              tabIndex={0}
              aria-label={`${LABEL[name]}. Flytta med piltangenterna, håll in skift för att ändra storlek.`}
              style={{
                left: `${a.x * 100}%`,
                top: `${a.y * 100}%`,
                width: `${a.w * 100}%`,
                height: `${a.h * 100}%`,
              }}
              onPointerDown={(e) => {
                box.current?.setPointerCapture(e.pointerId);
                const corner = (e.target as Element).classList.contains("cam-corner");
                drag.current = { name, corner, x: e.clientX, y: e.clientY };
              }}
              onKeyDown={(e) => {
                const step = {
                  ArrowLeft: [-1, 0],
                  ArrowRight: [1, 0],
                  ArrowUp: [0, -1],
                  ArrowDown: [0, 1],
                }[e.key];
                if (!step) return;
                e.preventDefault();
                move(name, step[0]! * 0.01, step[1]! * 0.01, e.shiftKey);
              }}
            >
              <span>{LABEL[name]}</span>
              <i className="cam-corner" aria-hidden="true" />
            </div>
          );
        })}
      </div>
      <div className="cam-acts">
        <Button variant="act" onClick={() => onSave(areas)} disabled={busy}>
          Spara
        </Button>
        <Button onClick={onNew} disabled={busy}>
          Ny bild
        </Button>
        <Button variant="quiet" onClick={onCancel} disabled={busy}>
          Avbryt
        </Button>
      </div>
    </div>
  );
}
