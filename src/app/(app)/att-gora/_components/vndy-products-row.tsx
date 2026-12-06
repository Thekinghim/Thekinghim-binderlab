/**
 * "Välj titel för 3 varor i Vndy-automaterna" överst på Att göra: varor utan titel i facken i
 * kopplade Vndy-automater (src/server/vndy/unmatched-notice.ts). Länken går till Datakällor →
 * Vndy → Varor och titlar, där titeln väljs. Bara ägare och admin (0 för andra).
 */

import Link from "next/link";

export function VndyProductsRow({ title }: { title: string | null }) {
  if (!title) return null;
  return (
    <section
      aria-label="Vndy-varor utan titel"
      className="rise mb-0 flex items-center justify-between gap-3 rounded-md border border-line bg-surface px-4 py-3 max-md:px-3 max-md:py-2"
    >
      <p className="min-w-0 text-base text-fg max-md:text-sm">
        {`${title}. Facken räknas inte i saldot och köpen får ingen titel förrän den är vald.`}
      </p>
      <Link
        href="/datakallor#vndy-varor"
        className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center text-sm text-muted underline-offset-2 hover:underline"
      >
        Välj titel
      </Link>
    </section>
  );
}
