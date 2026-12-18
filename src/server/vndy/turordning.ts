// Ren logik (inga anrop): testas utan databas.

function machineReadAt(config: unknown, externalId: string): unknown {
  const c = config as {
    vndy?: { machines?: Record<string, { txReadAt?: unknown } | null> };
  } | null;
  return c?.vndy?.machines?.[externalId]?.txReadAt;
}

/**
 * Automaterna i turordning: aldrig lästa först, sedan den vars köp lästes längst sedan.
 * Annars kan den första automaten ta hela tiden varje körning och de andra aldrig läsas.
 */
export function vndyMachinesOldestFirst<M extends { id: string }>(
  machines: readonly M[],
  config: unknown,
): M[] {
  const readAt = (m: M): number => {
    const t = machineReadAt(config, m.id);
    const ms = typeof t === "string" ? Date.parse(t) : NaN;
    return Number.isFinite(ms) ? ms : -Infinity;
  };
  return machines
    .map((m, i) => ({ m, i, at: readAt(m) }))
    .sort((a, b) => a.at - b.at || a.i - b.i)
    .map((x) => x.m);
}
