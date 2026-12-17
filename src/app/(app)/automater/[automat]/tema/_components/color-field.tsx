"use client";

import { useState } from "react";

import { alphaOf, normalizeColorText, rgbHex, toArgb } from "@/server/kiosk/theme-model";

/**
 * En färg i temat: färgväljaren (RGB), texten "#AARRGGBB" (eller "#RRGGBB") och täckningen i
 * procent. Ett felskrivet värde i texten stannar i fältet tills det är giltigt.
 */
export function ColorField({
  id,
  label,
  value,
  onChange,
  disabled,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (argb: string) => void;
  disabled?: boolean;
}) {
  const [text, setText] = useState(value);
  // Ett nytt värde utifrån (färgväljaren, kopiera, återställ) skriver över texten.
  const [shown, setShown] = useState(value);
  if (shown !== value) {
    setShown(value);
    setText(value);
  }
  const alpha = Math.round((alphaOf(value) / 255) * 100);
  const bad = normalizeColorText(text) === null;
  return (
    <div className="tema-color">
      <label htmlFor={`${id}-hex`}>{label}</label>
      <div className="tema-color-row">
        <input
          type="color"
          aria-label={`${label}: färg`}
          value={rgbHex(value)}
          disabled={disabled}
          onChange={(e) => onChange(toArgb(e.target.value, alphaOf(value)))}
        />
        <input
          id={`${id}-hex`}
          className="v2-input tema-hex"
          value={text}
          spellCheck={false}
          autoComplete="off"
          disabled={disabled}
          aria-invalid={bad || undefined}
          onChange={(e) => {
            setText(e.target.value);
            const v = normalizeColorText(e.target.value);
            if (v) {
              // Det man skriver står kvar (texten skrivs inte över medan man skriver).
              setShown(v);
              onChange(v);
            }
          }}
          onBlur={() => setText(value)}
        />
        <input
          type="number"
          className="v2-input num tema-alpha"
          aria-label={`${label}: täckning i procent`}
          min={0}
          max={100}
          value={alpha}
          disabled={disabled}
          onChange={(e) => {
            const pct = Math.max(0, Math.min(100, Number(e.target.value) || 0));
            onChange(toArgb(rgbHex(value), (pct / 100) * 255));
          }}
        />
        <span className="text-v2-xs text-v2-mute">%</span>
      </div>
    </div>
  );
}
