// Ren logik (inga anrop): testas utan databas.

type MachineState = { txReadAt?: unknown; txTriedAt?: unknown; txOkAt?: unknown } | null;

function machineState(config: unknown, externalId: string): MachineState | undefined {
  const c = config as { vndy?: { machines?: Record<string, MachineState> } } | null;
  return c?.vndy?.machines?.[externalId];
}

const time = (t: unknown): number => {
  const ms = typeof t === "string" ? Date.parse(t) : NaN;
  return Number.isFinite(ms) ? ms : -Infinity;
};

/**
 * Automaterna i turordning: aldrig lästa först, sedan den vars köp lästes (eller försökte
 * läsas) längst sedan. Annars kan den första automaten ta hela tiden varje körning och de andra
 * aldrig läsas, och en automat som fallerar hamnar sist i stället för att stoppa de andra.
 * En simulerad automat (inga köp) läses sist: den ska inte ta körningens enda säkra plats.
 */
export function vndyMachinesOldestFirst<M extends { id: string; isSimulated?: boolean }>(
  machines: readonly M[],
  config: unknown,
): M[] {
  const readAt = (m: M): number => {
    if (m.isSimulated) return Infinity;
    const st = machineState(config, m.id);
    return Math.max(time(st?.txReadAt), time(st?.txTriedAt));
  };
  return machines
    .map((m, i) => ({ m, i, at: readAt(m) }))
    .sort((a, b) => a.at - b.at || a.i - b.i)
    .map((x) => x.m);
}

/**
 * Tiden då alla automaternas köp senast var lästa: den äldsta av deras txOkAt (köpen lästa
 * klart). null när någon automat saknar en sådan tid (eller när listan är tom).
 */
export function vndyCaughtUpAt(config: unknown, externalIds: readonly string[]): string | null {
  if (externalIds.length === 0) return null;
  let oldest: number | null = null;
  for (const id of externalIds) {
    const ms = time(machineState(config, id)?.txOkAt);
    if (!Number.isFinite(ms)) return null;
    if (oldest === null || ms < oldest) oldest = ms;
  }
  return oldest === null ? null : new Date(oldest).toISOString();
}
