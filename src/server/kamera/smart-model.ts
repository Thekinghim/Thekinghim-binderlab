/**
 * Kamerans smarta funktioner, ren kod (delas av servern och sidan): jämförelsen med det
 * normala, när nästa kontroll görs, tiderna för rörelsenotisen och texterna.
 *
 * Jämförelsen räknas på 64 x 36 gråvärden. Den kan inte känna igen en person, bara om
 * automaten ser ut som den brukar.
 */

export const GRID_W = 64;
export const GRID_H = 36;
export type Grid = Uint8Array;

/** En ruta i bilden, som andelar (0–1). */
export interface Area {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}
export interface Areas {
  readonly screen: Area;
  readonly glass: Area;
}

/** Rutorna att börja med: en stor automat snett framifrån, med skärmen till höger om glaset. */
export const START_AREAS: Areas = {
  glass: { x: 0.4, y: 0.22, w: 0.23, h: 0.64 },
  screen: { x: 0.64, y: 0.48, w: 0.1, h: 0.3 },
};

export type Problem = "svarar-inte" | "logga-in" | "mork" | "vriden" | "skymd" | "slackt" | "skarm";

export interface EmptyLane {
  readonly slotNo: number;
  readonly name: string;
  readonly quantity: number;
}

export interface SmartState {
  /** Senaste kontrollen (ISO). */
  readonly at?: string | null;
  readonly problem?: Problem | null;
  /** Antal kontroller i rad med samma problem, och när den senaste räknades. */
  readonly streak?: number;
  readonly countedAt?: string;
  readonly shelfAt?: string;
  /** Hyllorna gick att läsa senast. */
  readonly shelfOk?: boolean;
  readonly shelfNote?: "budget" | "ai" | "otydlig" | null;
  /** Fack som såg tomma ut i två läsningar i rad. */
  readonly empty?: readonly EmptyLane[];
  /** Facken som såg tomma ut i den senaste läsningen. */
  readonly maybe?: readonly number[];
  /** När vi senast nådde kamerans händelser. */
  readonly motionAt?: string;
  readonly motionFailed?: boolean;
  readonly noticeAt?: string;
  /** Självtestet: begärt, och svaret från det senaste (bara antal). */
  readonly provNu?: boolean;
  readonly prov?: SelfTest;
}

export interface SelfTest {
  readonly at: string;
  /** Ljuddelar från kameran, i vilket format, och hur många prov som gick att packa upp. */
  readonly soundParts: number;
  readonly soundCodec: string | null;
  readonly soundSamples: number;
  /** Händelser som väntade hos Eufy, och hur många av dem från den här kameran. */
  readonly events: number | null;
  readonly mine: number | null;
  readonly persons: number | null;
  /** Någon av dem stod kvar (lastStay). */
  readonly stayed?: boolean;
  /** Någon telefon tog emot provnotisen. */
  readonly notice: boolean;
}

export interface SmartView {
  readonly watch: boolean;
  readonly shelf: boolean;
  /** `on`: den som tittar får notisen (en annan ägare kan ha sin egen). */
  readonly motion: { readonly on: boolean; readonly from: string; readonly to: string };
  readonly areas: Areas | null;
  readonly ready: boolean;
  readonly state: SmartState;
  readonly events: readonly { readonly kind: "person" | "motion"; readonly at: string }[];
  /** Den som tittar har notiser på i någon enhet. */
  readonly hasDevice: boolean;
  /** AI finns inkopplad. */
  readonly canRead: boolean;
}

export const validArea = (a: Area): boolean =>
  [a.x, a.y, a.w, a.h].every(Number.isFinite) &&
  a.x >= 0 &&
  a.y >= 0 &&
  a.w >= 0.03 &&
  a.h >= 0.03 &&
  a.x + a.w <= 1.0001 &&
  a.y + a.h <= 1.0001;

type Cells = readonly number[];

/** Rutorna vars mitt ligger i området: ljus precis utanför skärmen ska inte räknas. */
function cellsOf(a: Area): Cells {
  const out: number[] = [];
  for (let y = 0; y < GRID_H; y++) {
    for (let x = 0; x < GRID_W; x++) {
      const cx = (x + 0.5) / GRID_W;
      const cy = (y + 0.5) / GRID_H;
      if (cx >= a.x && cx < a.x + a.w && cy >= a.y && cy < a.y + a.h) out.push(y * GRID_W + x);
    }
  }
  return out;
}

const mean = (g: Grid, cells: Cells) => cells.reduce((s, c) => s + g[c]!, 0) / cells.length;

function bright(g: Grid, cells: Cells): number {
  const v = cells.map((c) => g[c]!).sort((a, b) => a - b);
  return v[Math.floor((v.length - 1) * 0.9)]!;
}

/** Hur lika två mönster är (−1 till 1), oberoende av hur ljust det är. */
function likeness(a: Grid, b: Grid, cells: Cells, dx = 0, dy = 0): number {
  const va: number[] = [];
  const vb: number[] = [];
  for (const c of cells) {
    const x = (c % GRID_W) + dx;
    const y = Math.floor(c / GRID_W) + dy;
    if (x < 0 || y < 0 || x >= GRID_W || y >= GRID_H) continue;
    va.push(a[c]!);
    vb.push(b[y * GRID_W + x]!);
  }
  if (va.length < cells.length / 2) return 0;
  const ma = va.reduce((s, v) => s + v, 0) / va.length;
  const mb = vb.reduce((s, v) => s + v, 0) / vb.length;
  let ab = 0;
  let aa = 0;
  let bb = 0;
  for (let i = 0; i < va.length; i++) {
    const p = va[i]! - ma;
    const q = vb[i]! - mb;
    ab += p * q;
    aa += p * p;
    bb += q * q;
  }
  return aa === 0 || bb === 0 ? 0 : ab / Math.sqrt(aa * bb);
}

/** Vad som är fel jämfört med det normala, eller null när allt ser ut som det ska. */
export function findProblem(reference: Grid, now: Grid, areas: Areas): Problem | null {
  const all = Array.from({ length: GRID_W * GRID_H }, (_, i) => i);
  if (bright(now, all) < 14) return "mork";
  const screen = cellsOf(areas.screen);
  const glass = cellsOf(areas.glass);
  const inScreen = new Set(screen);
  const machine = new Set([...screen, ...glass]);
  const around = all.filter((c) => !machine.has(c));
  const screenDark = bright(now, screen) < 0.45 * bright(reference, screen);
  const glassDark = mean(now, glass) < 0.45 * mean(reference, glass);
  const still = likeness(reference, now, around) >= 0.45;
  if (still && screenDark && glassDark) return "slackt";
  // Skärmen räknas inte med: den visar olika saker hela tiden.
  const rest = all.filter((c) => !inScreen.has(c));
  if (!still) {
    let best = 0;
    for (let dy = -10; dy <= 10; dy++) {
      for (let dx = -18; dx <= 18; dx++) {
        if (Math.abs(dx) + Math.abs(dy) < 2) continue;
        best = Math.max(best, likeness(reference, now, rest, dx, dy));
      }
    }
    if (best >= 0.7) return "vriden";
  }
  if (likeness(reference, now, glass) < 0.3) return still ? "skymd" : "vriden";
  return screenDark ? "skarm" : null;
}

/** Det normala följer långsamt med (årstid, nya varor), bara när allt ser bra ut. */
export function blend(reference: Grid, now: Grid): Grid {
  return reference.map((v, i) => Math.round(v * 0.85 + now[i]! * 0.15));
}

/* --- Tider --- */

function local(at: Date, timeZone: string): { minutes: number } {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const n = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  return { minutes: n("hour") * 60 + n("minute") };
}

const MINUTE = 60_000;
/** Kontrollerna på dagen (lokal tid): när butiken är öppen och ljuset är som vanligt. */
export const CHECK_HOURS = [9, 12, 15, 18] as const;
/** Efter ett problem: titta igen snart, någon kan ha stått i vägen. */
export const RECHECK_MINUTES = 10;
/** När problemet har larmats: en gång i timmen tills det är löst. */
export const ALERTED_MINUTES = 60;
/** Så många kontroller i rad innan vi larmar. */
export const CONFIRM = 2;
export const CONFIRM_SILENT = 3;

export const confirmed = (problem: Problem, streak: number): boolean =>
  streak >= (problem === "svarar-inte" ? CONFIRM_SILENT : CONFIRM);

/** Två kontroller tätare än så räknas som en: samma kund kan stå kvar. */
export const COUNT_GAP_MINUTES = 5;

/** Räknar kontroller i rad med samma problem. */
export function nextStreak(
  before: SmartState,
  problem: Problem | null,
  now: Date,
): Pick<SmartState, "streak" | "countedAt"> {
  if (!problem) return { streak: 0 };
  const at = now.toISOString();
  if (before.problem !== problem || !before.streak) return { streak: 1, countedAt: at };
  const last = before.countedAt ? Date.parse(before.countedAt) : 0;
  return now.getTime() - last >= COUNT_GAP_MINUTES * MINUTE
    ? { streak: before.streak + 1, countedAt: at }
    : { streak: before.streak };
}

/** Nästa ordinarie kontroll. */
export function nextCheck(now: Date, timeZone: string): Date {
  for (let m = 1; m <= 25 * 60; m++) {
    const t = new Date(Math.floor(now.getTime() / MINUTE) * MINUTE + m * MINUTE);
    const { minutes } = local(t, timeZone);
    if (minutes % 60 === 0 && (CHECK_HOURS as readonly number[]).includes(minutes / 60)) return t;
  }
  return new Date(now.getTime() + 6 * 60 * MINUTE);
}

const clock = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** Är tiden inom fönstret? Från = till betyder dygnet runt. Fönstret får gå över midnatt. */
export function inWindow(at: Date, from: string, to: string, timeZone: string): boolean {
  const { minutes } = local(at, timeZone);
  const a = clock(from);
  const b = clock(to);
  return a === b || (a < b ? minutes >= a && minutes < b : minutes >= a || minutes < b);
}

export const POLL_MINUTES = 1;
/** Gick händelserna inte att hämta med en ny inloggning väntar vi så här länge. */
export const POLL_RETRY_MINUTES = 10;
/** Så ofta anmäls mottagaren på nytt till Eufy (en vanlig inloggning). */
export const REGISTER_HOURS = 6;

/** Nästa hämtning av händelser: varje minut i fönstret, annars när det börjar. */
export function nextPoll(now: Date, from: string, to: string, timeZone: string): Date {
  // En halv minut tidigare, så att schemat (varje minut) aldrig missar ett varv.
  const soon = new Date(now.getTime() + POLL_MINUTES * MINUTE - MINUTE / 2);
  if (inWindow(now, from, to, timeZone) || inWindow(soon, from, to, timeZone)) return soon;
  for (let m = POLL_MINUTES; m <= 25 * 60; m++) {
    const t = new Date(now.getTime() + m * MINUTE);
    if (inWindow(t, from, to, timeZone)) return t;
  }
  return soon;
}

/** Högst en rörelsenotis per kvart och automat. */
export const NOTICE_GAP_MINUTES = 15;
/** Äldre händelser än så här sparas men ger ingen notis. */
export const NOTICE_MAX_AGE_MINUTES = 30;

/** Så länge ska en person ha synts innan det räknas som att stå kvar. */
export const STAY_MIN_S = 20;
/** Längre uppehåll än så här mellan två händelser betyder en ny person. */
export const STAY_GAP_S = 180;

/**
 * Det senaste besöket där någon stod kvar vid automaten: kameran såg en person minst två gånger.
 * En enda händelse är någon som gick förbi. null = ingen stod kvar.
 */
export function lastStay(times: readonly Date[]): { from: Date; to: Date } | null {
  const sorted = times.map((t) => t.getTime()).sort((a, b) => a - b);
  let found: { from: Date; to: Date } | null = null;
  let start = sorted[0];
  sorted.forEach((t, i) => {
    if (i === 0 || t - sorted[i - 1]! > STAY_GAP_S * 1000) start = t;
    if (t - start! >= STAY_MIN_S * 1000) found = { from: new Date(start!), to: new Date(t) };
  });
  return found;
}

/* --- Texter --- */

export const PROBLEM_TEXT: Readonly<Record<Problem, { title: string; help: string }>> = {
  "svarar-inte": {
    title: "Kameran svarar inte",
    help: "Kontrollera att kameran har ström och wifi.",
  },
  "logga-in": {
    title: "Kameran behöver loggas in igen",
    help: "Öppna kameran på automatens sida, tryck på Byt konto och logga in.",
  },
  mork: {
    title: "Kameran ser bara mörker",
    help: "Det kan vara släckt i lokalen, eller något framför kameran.",
  },
  vriden: {
    title: "Kameran verkar ha flyttats",
    help: "Vrid tillbaka den, eller tryck på Ändra rutorna om den ska sitta så.",
  },
  skymd: {
    title: "Något skymmer automaten",
    help: "Titta på livebilden och se vad som står i vägen.",
  },
  slackt: {
    title: "Automaten ser släckt ut",
    help: "Både skärmen och glaset är mörka. Kontrollera strömmen.",
  },
  skarm: {
    title: "Skärmen ser svart ut",
    help: "Starta om automaten om skärmen inte svarar.",
  },
};

export function shelfText(empty: readonly EmptyLane[]): { title: string; detail: string } {
  const nos = empty.map((l) => l.slotNo);
  return {
    title:
      nos.length === 1
        ? `Fack ${nos[0]} ser tomt ut`
        : `${nos.length} fack ser tomma ut: ${nos.slice(0, 6).join(", ")}`,
    detail: `${empty
      .slice(0, 4)
      .map((l) => `Fack ${l.slotNo}: ${l.name}, ${l.quantity} st enligt Binderlab.`)
      .join(" ")} Kontrollera om något har fastnat eller om antalet är fel.`,
  };
}
