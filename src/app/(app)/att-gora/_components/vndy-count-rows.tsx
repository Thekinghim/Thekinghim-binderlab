/**
 * "Räkna fack 51 i BL-007" överst på Att göra: Vndy-fack med räknestatusen "Behöver räknas"
 * (src/server/vndy/lane-settings.ts). Länken går till automaten i Fyll på, där antalet räknas
 * och sparas (då blir facken räknade). Ägare, admin och påfyllare.
 */

import Link from "next/link";

import { vndyCountHref, type ExtraTodo } from "../_lib/model";

export function VndyCountRows({ rows }: { rows: readonly ExtraTodo[] }) {
  if (rows.length === 0) return null;
  return (
    <>
      {rows.map((r) => (
        <section
          key={r.key}
          aria-label="Vndy-fack att räkna"
          className="rise mb-0 flex items-center justify-between gap-3 rounded-md border border-line bg-surface px-4 py-3 max-md:px-3 max-md:py-2"
        >
          <p className="min-w-0 text-base text-fg max-md:text-sm">
            {`${r.title}. Räkna packen i facket och spara antalet i Fyll på.`}
          </p>
          <Link
            href={vndyCountHref(r.key) ?? "/fyll-pa"}
            className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center text-sm text-muted underline-offset-2 hover:underline"
          >
            Räkna
          </Link>
        </section>
      ))}
    </>
  );
}
