import Link from "next/link";

/**
 * Genvägar överst på Hem till det ägaren använder mest: Rapporter och Inköpspriser
 * (ägarens begäran, dec. 2026). Bara länkar, ingen läsning: kortet håller aldrig upp sidan.
 */
export function HemShortcuts() {
  return (
    <nav aria-label="Genvägar" className="hem-sc">
      <Link prefetch={false} href="/rapporter" className="hem-sc-a">
        <span className="hem-sc-t">Rapporter</span>
        <span className="hem-sc-s">Butiksrapport för valfria datum</span>
      </Link>
      <Link prefetch={false} href="/inkopspriser" className="hem-sc-a">
        <span className="hem-sc-t">Inköpspriser</span>
        <span className="hem-sc-s">Vad ni köper in varje vara för</span>
      </Link>
    </nav>
  );
}
