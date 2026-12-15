/**
 * Databasanslutning för servern (Drizzle + postgres.js).
 *
 * Två ingångar:
 *
 * - `withRls(claims, fn)`: kör `fn` i en transaktion som den inloggade
 *   användaren: `set local role authenticated` och JWT-claims i
 *   `request.jwt.claims`, precis som Supabase/PostgREST. RLS gäller fullt ut.
 *   Det här är standardvägen för allt som görs på uppdrag av en användare.
 *
 * - `getServiceDb()`: anslutningen som databasägare. KRINGGÅR RLS. Får BARA
 *   användas i serverjobb och skript (schemalagd import, gallring, migrering,
 *   seed) där det inte finns någon användare, aldrig för att svara på en
 *   användares begäran. Triggers (organization_id, append-only, perioder)
 *   gäller fortfarande.
 *
 * Fungerar mot både lokal Postgres och Supabase (anslutning som postgres).
 * Mot Supabase-poolern i transaktionsläge (port 6543) stängs prepared
 * statements av automatiskt.
 */

import "server-only";

import { sql, type SQL } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres, { type Sql } from "postgres";

import * as schema from "./schema";

export type Db = PostgresJsDatabase<typeof schema> & { $client: Sql };
/** Transaktionen som `withRls` och `db.transaction` ger. */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export interface RlsClaims {
  /** auth.users.id för den inloggade användaren. */
  sub: string;
  email?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface DbCache {
  url: string;
  db: Db;
}

const globalForDb = globalThis as typeof globalThis & { __binderlabDb?: DbCache };

function isTransactionPooler(url: string): boolean {
  try {
    const u = new URL(url);
    return u.port === "6543" || u.searchParams.get("pgbouncer") === "true";
  } catch {
    return false;
  }
}

/**
 * Sekunder som en ledig anslutning hålls öppen. På Vercel fryses funktionen mellan anrop:
 * en anslutning som legat kvar sedan förra anropet kan vara död utan att processen vet
 * det, och nästa fråga på den blir hängande tills funktionen dödas. En ledig anslutning
 * stängs därför efter en kort stund (nästa fråga öppnar en ny).
 */
const IDLE_TIMEOUT_S = 20;
/** Sekunder att vänta på en ny anslutning innan det blir ett fel i stället för en väntan. */
const CONNECT_TIMEOUT_S = 10;

/**
 * Högst så många frågor åt gången på en anslutning. postgres.js skickar annars nästa fråga
 * på en anslutning som redan väntar på svar (pipelining, upp till 100) när poolen är full.
 * Genom Supabase-poolern i transaktionsläge (Supavisor) har sådana frågor blivit hängande
 * utan svar (jfr porsager/postgres#970): den dagliga kontrollen, som kör flera frågor
 * samtidigt i en pool med tre anslutningar, fick samma kontroller "Blev inte klar på 60
 * sekunder" varje morgon fast frågorna tar millisekunder. Mot poolern väntar en fråga därför
 * på en ledig anslutning i stället; mot en direkt anslutning gäller standardvärdet.
 */
export function maxPipelineFor(url: string): number | undefined {
  return isTransactionPooler(url) ? 1 : undefined;
}

function createDb(url: string, max?: number): Db {
  const client = postgres(url, {
    max: max ?? (Number.parseInt(process.env.DATABASE_POOL_MAX ?? "10", 10) || 10),
    max_pipeline: maxPipelineFor(url),
    prepare: !isTransactionPooler(url),
    onnotice: () => {},
    idle_timeout: Number.parseInt(process.env.DATABASE_IDLE_TIMEOUT ?? "", 10) || IDLE_TIMEOUT_S,
    connect_timeout: CONNECT_TIMEOUT_S,
    connection: { application_name: "binderlab", TimeZone: "UTC" },
  });
  return drizzle(client, { schema });
}

/**
 * Anslutning som databasägare (kringgår RLS). Endast för serverjobb och
 * skript, se filhuvudet. Återanvänds mellan anrop (och mellan HMR-laddningar
 * i utvecklingsläge).
 */
export function getServiceDb(): Db {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL saknas.");
  }
  const cached = globalForDb.__binderlabDb;
  if (cached && cached.url === url) {
    return cached.db;
  }
  const db = createDb(url);
  globalForDb.__binderlabDb = { url, db };
  watchForThaw();
  return db;
}

/**
 * Sekunder som frågor redan på väg i en utbytt pool får för att bli klara innan poolen
 * rivs. Efter en frysning eller ett anslutningsfel kan poolens övriga anslutningar vara
 * friska och mitt i andra förfrågningars frågor (Vercel kör flera förfrågningar i samma
 * process): de ska inte dödas bara för att den här förfrågan fick en ny pool.
 */
const DROP_GRACE_S = 10;

/**
 * Släpper den delade anslutningen (nästa getServiceDb() öppnar en ny). Med `only`: bara om
 * den delade fortfarande är just den (flera förfrågningar som misslyckas samtidigt ska inte
 * stänga varandras nya anslutning). `graceS`: hur länge pågående frågor får fortsätta på
 * den gamla innan den rivs (0: direkt, för en anslutning som bevisligen inte svarar).
 */
function dropServiceDb(only?: Db, graceS = 0): void {
  const cached = globalForDb.__binderlabDb;
  if (!cached || (only && cached.db !== only)) return;
  globalForDb.__binderlabDb = undefined;
  // Väntar inte: en fråga som hänger på en död anslutning blir aldrig klar.
  void cached.db.$client.end({ timeout: graceS }).catch(() => {});
}

/**
 * Felkoder från postgres.js som betyder att anslutningen aldrig kom fram (eller dog), inte
 * att en fråga var fel. CONNECT_TIMEOUT är det typiska efter att Vercel frusit funktionen
 * medan en anslutning öppnades: tidsgränsen (connect_timeout) löper ut i samma ögonblick som
 * funktionen tinar, och postgres.js avvisar sedan varje ny fråga i poolen direkt med samma
 * fel (pool.js failingFast) i stället för att försöka igen. Se docs/operations.md.
 */
const CONNECTION_ERROR_CODES = new Set([
  "CONNECT_TIMEOUT",
  "CONNECTION_CLOSED",
  "CONNECTION_DESTROYED",
  "CONNECTION_ENDED",
  "ECONNRESET",
]);

/** Ett anslutningsfel, också inslaget i Drizzles DrizzleQueryError (cause). */
export function isConnectionError(error: unknown): boolean {
  let e: unknown = error;
  for (let depth = 0; depth < 4 && e && typeof e === "object"; depth += 1) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && CONNECTION_ERROR_CODES.has(code)) return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

/** Hur ofta processen kollar om den legat fryst, och hur stor lucka som räknas som fryst. */
export const THAW_TICK_MS = 1_000;
export const THAW_GAP_MS = 5_000;

export interface ThawWatchDeps {
  readonly onThaw: () => void;
  readonly now?: () => number;
  readonly tickMs?: number;
  readonly gapMs?: number;
}

/**
 * Kör `onThaw` när processen märkbart legat still (Vercel fryser funktionen mellan anrop).
 * Ett timeranrop som kommer långt efter sin tid betyder att processen var fryst: tinandet
 * kör förfallna timers före nästa förfrågan, så den delade anslutningen hinner bytas ut
 * innan den nya förfrågan når poolen. Timern håller inte processen vid liv (unref).
 */
export function startThawWatch(deps: ThawWatchDeps): () => void {
  const now = deps.now ?? Date.now;
  const tick = deps.tickMs ?? THAW_TICK_MS;
  const gap = deps.gapMs ?? THAW_GAP_MS;
  let last = now();
  const timer = setInterval(() => {
    const t = now();
    const frozen = t - last > gap;
    last = t;
    if (frozen) deps.onThaw();
  }, tick);
  (timer as { unref?: () => void }).unref?.();
  return () => clearInterval(timer);
}

const globalForThaw = globalThis as typeof globalThis & { __binderlabThawWatch?: boolean };

/**
 * Efter en frysning kan poolen ha anslutningar som dött och försök som just "tog för lång
 * tid" (CONNECT_TIMEOUT): nytt arbete får en ny pool. Den gamla stängs INTE (retireServiceDb):
 * ett jobb som redan har den (cron-routerna tar den en gång, t.ex. den dagliga kontrollen)
 * ska köra klart, och en sen timer betyder inte alltid en frysning (en händelseloop som
 * varit upptagen i fem sekunder ser likadan ut). Förut revs den gamla poolen efter 10 s,
 * och jobbets frågor avbröts eller avvisades mitt i. Lediga anslutningar i den gamla
 * stängs efter IDLE_TIMEOUT_S.
 */
export function retireAfterThaw(): void {
  retireServiceDb();
}

function watchForThaw(): void {
  if (globalForThaw.__binderlabThawWatch) return;
  globalForThaw.__binderlabThawWatch = true;
  startThawWatch({ onThaw: retireAfterThaw });
}

/** Så länge får frågan "lever anslutningen?" ta innan anslutningen byts ut. */
export const DB_PING_TIMEOUT_MS = 5_000;

export interface FreshDbDeps<T> {
  /** Den delade anslutningen (skapas om den saknas). */
  readonly get: () => T;
  /** Släpper den delade anslutningen utan att vänta på frågor som hänger. */
  readonly drop: () => void;
  /** En enkel fråga. Ska kasta eller aldrig bli klar när anslutningen är död. */
  readonly ping: (db: T) => Promise<unknown>;
  readonly timeoutMs?: number;
}

async function answers<T>(deps: FreshDbDeps<T>, db: T): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), deps.timeoutMs ?? DB_PING_TIMEOUT_MS);
  });
  try {
    return await Promise.race([
      deps.ping(db).then(
        () => true as const,
        () => false as const,
      ),
      late,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * En anslutning som bevisligen svarar. Svarar den delade inte inom tidsgränsen (död efter
 * att funktionen legat fryst) släpps den och en ny öppnas. Kastar om inte heller den svarar:
 * då är databasen onåbar, och det ska bli ett fel på sekunder i stället för att jobbet
 * hänger tills det dödas utan spår.
 */
export async function freshDbWith<T>(deps: FreshDbDeps<T>): Promise<T> {
  const first = deps.get();
  if (await answers(deps, first)) return first;
  deps.drop();
  const second = deps.get();
  if (await answers(deps, second)) return second;
  throw new Error("Databasen svarar inte.");
}

/**
 * Systemrollens anslutning för ett schemalagt jobb, kontrollerad först (se freshDbWith).
 * Varje cron-route börjar här. Också getServiceDb() och withRls() får den nya anslutningen
 * efter ett byte, eftersom den delade pekar om.
 */
export function freshServiceDb(): Promise<Db> {
  return freshDbWith<Db>({
    get: getServiceDb,
    drop: () => dropServiceDb(),
    ping: (db) => db.execute(sql`select 1`),
  });
}

/**
 * Ny pool för nytt arbete, utan att stänga den gamla. Används från sidornas väg (withRls):
 * där kan samma process samtidigt köra ett jobb (Awish-synken, importen, avräkningar) på den
 * gamla poolen, och ett `end()` skulle avbryta jobbets frågor mitt i (bara en del av stegen
 * sparade) eller avvisa dess nästa fråga. Den gamla poolen får i stället köra klart det den
 * har: lediga anslutningar stängs efter IDLE_TIMEOUT_S, och en död anslutning faller på
 * TCP-keepalive. Kostnaden för ett falskt larm (en långsam men levande pool) är bara några
 * anslutningar till under en stund.
 */
function retireServiceDb(): void {
  globalForDb.__binderlabDb = undefined;
}

/**
 * Efter så här lång tystnad (ms) kontrolleras den delade anslutningen innan nästa
 * transaktion (withRls). Kortare än IDLE_TIMEOUT_S: en längre tystnad betyder oftast att
 * funktionen legat fryst (Vercel), och då kan anslutningarna vara döda utan att processen
 * vet det. Förut hängde då nästa sida (t.ex. ett periodbyte på Hem) tills funktionen dödades.
 */
export const DB_IDLE_CHECK_MS = 10_000;
/** Så länge kontrollen efter en tystnad får ta (sidorna väntar på den). */
export const DB_IDLE_PING_TIMEOUT_MS = 2_500;
/**
 * Så länge en transaktion får vänta på att komma igång (en ledig anslutning, begin och
 * RLS-satsen) innan den avbryts med ett fel i stället för att hänga. Själva frågorna har
 * ingen gräns här (importer och jobb kan ta tid).
 */
export const DB_START_TIMEOUT_MS = 15_000;

export interface IdleGuardDeps {
  readonly now: () => number;
  readonly idleMs: number;
  /** Kontrollen (kastar när databasen inte svarar). */
  readonly check: () => Promise<unknown>;
}

/**
 * Kontroll efter tystnad: `ready()` kör `check` (en i taget, delad mellan samtidiga anrop)
 * när det gått längre än `idleMs` sedan någon transaktion började eller slutade, annars
 * ingenting. Första gången (nystartad process, nya anslutningar) kontrolleras inget.
 *
 * En transaktion som har hängt sig (startad före frysningen) räknas inte som liv: det är
 * just då kontrollen behövs. Kontrollen går via poolen, där en lång import bara håller en
 * av anslutningarna.
 */
export function createIdleGuard(deps: IdleGuardDeps) {
  let last: number | null = null;
  let running: Promise<void> | null = null;
  const touch = () => {
    last = deps.now();
  };
  return {
    begin: touch,
    end: touch,
    ready(): Promise<void> {
      if (running) return running;
      if (last === null || deps.now() - last <= deps.idleMs) return Promise.resolve();
      running = deps
        .check()
        .then(() => {
          last = deps.now();
        })
        .finally(() => {
          running = null;
        });
      return running;
    },
  };
}

const globalForGuard = globalThis as typeof globalThis & {
  __binderlabDbGuard?: ReturnType<typeof createIdleGuard>;
};

function dbGuard(): ReturnType<typeof createIdleGuard> {
  globalForGuard.__binderlabDbGuard ??= createIdleGuard({
    now: Date.now,
    idleMs: DB_IDLE_CHECK_MS,
    check: () =>
      freshDbWith<Db>({
        get: getServiceDb,
        // Inte dropServiceDb: kontrollen körs från en sida, se retireServiceDb.
        drop: retireServiceDb,
        ping: (db) => db.execute(sql`select 1`),
        timeoutMs: DB_IDLE_PING_TIMEOUT_MS,
      }),
  });
  return globalForGuard.__binderlabDbGuard;
}

/**
 * `run` som avbryts med ett fel om den inte har kommit igång (`started()`) inom `ms`:
 * `onStall` körs då (markerar transaktionen som övergiven och ger nytt arbete en ny pool) och
 * felet kastas, så att kortet visar Försök
 * igen i stället för att sidan hänger.
 */
export function startWithin<T>(
  run: Promise<T>,
  started: () => boolean,
  ms: number,
  onStall: () => void,
): Promise<T> {
  run.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      if (started()) return;
      onStall();
      reject(new Error("Databasen svarar inte (transaktionen kom inte igång)."));
    }, ms);
    (timer as { unref?: () => void }).unref?.();
  });
  stalled.catch(() => {});
  return Promise.race([run, stalled]).finally(() => clearTimeout(timer));
}

/** En egen anslutning vid sidan av den delade poolen (openOwnServiceDb). */
export interface OwnDb {
  readonly db: Db;
  /** Stänger anslutningen. Väntar inte på en fråga som hänger. */
  readonly close: () => void;
}

/**
 * En egen anslutning (en enda) vid sidan av den delade poolen, för det som måste sparas även
 * när poolens alla anslutningar hänger på frågor som aldrig blir klara (t.ex. den dagliga
 * kontrollens resultatrad). Samma inställningar som poolen. Stängs av den som öppnade den.
 */
export function openOwnServiceDb(): OwnDb {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL saknas.");
  }
  const db = createDb(url, 1);
  return {
    db,
    close: () => void db.$client.end({ timeout: 0 }).catch(() => {}),
  };
}

/** Stänger den delade anslutningen (för skript och tester). */
export async function closeServiceDb(): Promise<void> {
  const cached = globalForDb.__binderlabDb;
  globalForDb.__binderlabDb = undefined;
  if (cached) {
    await cached.db.$client.end();
  }
}

/** Typen text i Postgres (pg_type.oid). */
const TEXT_OID = 25;

/**
 * Claims och roll i EN sats (som "set local role authenticated"; båda gäller bara
 * transaktionen). Claims skickas som en parameter med känd typ (text): en parameter utan typ
 * beskrivs först av postgres.js (en rundresa till), och rollen var en egen sats. Fem
 * rundresor per transaktion blir tre (begin, den här, commit), och sidorna kör många.
 */
export function rlsSetup(client: Sql, jwt: string): SQL {
  const claims = client.typed(jwt, TEXT_OID);
  // idle_in_transaction_session_timeout: en transaktion vars funktion frysts eller avbrutits
  // (Vercel fryser funktionen när svaret är skickat) stängs av databasen efter 30 s i stället
  // för att hålla en av poolens få anslutningar tills funktionen dödas. Annars tar
  // anslutningarna slut och alla sidor hänger.
  return sql`select set_config('request.jwt.claims', ${claims}, true), set_config('role', 'authenticated', true), set_config('idle_in_transaction_session_timeout', '30s', true)`;
}

export interface RetryDeps<D> {
  readonly get: () => D;
  /** Släpper `db` om den fortfarande är den delade (nästa get() öppnar en ny). */
  readonly drop: (db: D) => void;
}

/**
 * Kör `run(db, enter)` och, om det föll på ett anslutningsfel INNAN `enter()` anropats
 * (alltså innan transaktionen ens började: inget har körts), en gång till på en ny
 * anslutning. Fel efter `enter()` kastas som de är: där kan något redan ha körts.
 */
export async function withConnectionRetry<D, T>(
  deps: RetryDeps<D>,
  run: (db: D, enter: () => void) => Promise<T>,
): Promise<T> {
  const db = deps.get();
  let entered = false;
  try {
    return await run(db, () => {
      entered = true;
    });
  } catch (error) {
    if (entered || !isConnectionError(error)) throw error;
    deps.drop(db);
    return run(deps.get(), () => {});
  }
}

/**
 * Kör `fn` i en transaktion som användaren `claims.sub` med RLS påslaget.
 * Allt i `fn` måste gå via `tx`. Transaktionen rullas tillbaka om `fn` kastar.
 * Gick det inte att få en anslutning (t.ex. CONNECT_TIMEOUT efter att funktionen legat
 * fryst) försöks det en gång till på en ny anslutning, innan `fn` körts.
 */
export async function withRls<T>(claims: RlsClaims, fn: (tx: Tx) => Promise<T>): Promise<T> {
  if (!UUID.test(claims.sub)) {
    throw new TypeError("withRls: sub måste vara ett uuid.");
  }
  const jwt = JSON.stringify({
    sub: claims.sub,
    email: claims.email,
    role: "authenticated",
    aud: "authenticated",
  });
  // Efter en tystnad (fryst funktion): kontrollera anslutningen först (en rundresa).
  const guard = dbGuard();
  await guard.ready();
  guard.begin();
  let started = false;
  let abandoned = false;
  const run = withConnectionRetry<Db, T>(
    { get: getServiceDb, drop: (db) => dropServiceDb(db, DROP_GRACE_S) },
    (db, enter) =>
      db.transaction(async (tx) => {
        enter();
        // Gav anroparen upp innan transaktionen kom igång (startWithin) får `fn` aldrig köras
        // senare: en ändring som användaren fick ett fel för ska inte sparas i efterhand.
        if (abandoned) throw new Error("Transaktionen avbröts innan den kom igång.");
        await tx.execute(rlsSetup(db.$client, jwt));
        if (abandoned) throw new Error("Transaktionen avbröts innan den kom igång.");
        started = true;
        return fn(tx);
      }),
  ).finally(() => guard.end());
  // Kom den inte igång: bara den här transaktionen avbryts, och nytt arbete får en ny pool
  // (retireServiceDb). Den gamla poolen stängs inte, så andra frågor i processen (jobb,
  // andra förfrågningar) körs klart; en full pool är oftast bara långsam, inte död.
  return startWithin(
    run,
    () => started,
    DB_START_TIMEOUT_MS,
    () => {
      abandoned = true;
      retireServiceDb();
    },
  );
}
