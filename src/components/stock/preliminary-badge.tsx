import { cn } from "@/lib/cn";
import { PRELIMINARY_LABEL, preliminaryHint } from "@/lib/preliminary-stock";

/**
 * TILLFÄLLIGT (Preliminärt saldo, src/lib/preliminary-stock.ts): liten etikett "Preliminärt"
 * vid ett antal som är saldot minus köp som Awish inte registrerat. Förklaringen står i
 * tooltipen (title) och för skärmläsare. Visas inte när inga köp saknas.
 */
export function PreliminaryBadge({
  unregistered,
  className,
}: {
  unregistered: number | null | undefined;
  className?: string;
}) {
  if (!unregistered || unregistered <= 0) return null;
  const hint = preliminaryHint(unregistered);
  return (
    <span
      title={hint}
      className={cn(
        "inline-flex items-center rounded-full border border-v2-line2 px-1.5 py-px text-v2-xs leading-tight font-[600] whitespace-nowrap text-v2-mute",
        className,
      )}
    >
      {PRELIMINARY_LABEL}
      <span className="sr-only">{`. ${hint}`}</span>
    </span>
  );
}
