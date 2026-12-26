/**
 * Kamerans smarta funktioner:
 *
 *   Kameravakten   jämför automaten med hur den brukar se ut (smart-model.ts) några gånger om
 *                  dagen. Ett problem ska synas flera kontroller i rad innan det larmas, så att
 *                  en kund som står framför inte räknas.
 *   Hyllorna       läser glasrutan två gånger om dagen (shelf.ts) och säger till när ett fack
 *                  ser tomt ut fast Binderlab räknar med packar där.
 *   Rörelsenotisen hämtar kamerans egna händelser varje minut under de valda tiderna (inbox.ts).
 *
 * Bilder finns bara i minnet medan de läses. Bara ägare och admin ändrar och läser. Det
 * schemalagda jobbet kör som systemroll för rader som någon av dem har slagit på.
 */

import "server-only";

import { sql } from "drizzle-orm";
import { z } from "zod";

import { getServiceDb } from "@/db/client";
import { withUserDbFor } from "@/server/access";
import type { Viewer } from "@/server/data/core/loaders";
import { raiseAndNotify } from "@/server/monitoring/failures";
import { resolveSystemAlert } from "@/server/monitoring/system-alerts";
import { getPushSender, type PushPayload, type PushSender } from "@/server/notify/push";

import {
  openEufyClient,
  ReceiverRejected,
  type CameraClient,
  type CameraEvent,
  type OpenCameraClient,
  type VideoFrame,
} from "./eufy";
import { openAudio } from "./audio";
import { asReceiver, readInbox, type Receiver } from "./inbox";
import { codecString } from "./protocol";
import { decodePicture, gridOf, jpegOf, type Picture } from "./picture";
import { readShelf, shelfReader, type ShelfReader } from "./shelf";
import {
  ALERTED_MINUTES,
  blend,
  confirmed,
  findProblem,
  inWindow,
  lastStay,
  nextCheck,
  nextPoll,
  nextStreak,
  NOTICE_GAP_MINUTES,
  NOTICE_MAX_AGE_MINUTES,
  POLL_RETRY_MINUTES,
  PROBLEM_TEXT,
  RECHECK_MINUTES,
  REGISTER_HOURS,
  shelfText,
  validArea,
  type Areas,
  type EmptyLane,
  type Problem,
  type SelfTest,
  type SmartState,
  type SmartView,
} from "./smart-model";
import { cameraStateFor, readLogin, readSecret, saveSecretAfter } from "./store";

export interface SmartDeps {
  readonly open?: OpenCameraClient;
  readonly reader?: ShelfReader | null;
  readonly sender?: PushSender | null;
  readonly now?: Date;
  readonly frameTimeoutMs?: number;
  readonly listenMs?: number;
  /** Den snabba läsningen av händelserna. */
  readonly inbox?: typeof readInbox;
  /** Väntan innan en nekad läsning görs om. */
  readonly retryMs?: number;
  readonly soundMs?: number;
  /** Efter så lång tid startar jobbet inga fler automater. */
  readonly runMs?: number;
}

const MINUTE = 60_000;
/** Så länge väntar vi på en bild. */
const FRAME_TIMEOUT_MS = 40_000;
/** Köade händelser kommer direkt efter anslutningen. */
const LISTEN_MS = 6_000;
const SHELF_GAP_HOURS = 8;
/** Gick hyllorna inte att se (någon stod framför) läses de vid nästa kontroll. */
const SHELF_RETRY_HOURS = 2;
/** Tätare än så läses hyllorna inte, inte heller med Kolla nu. */
const SHELF_MIN_MINUTES = 10;
/** Jobbet får ta 280 s: en automat tar som mest ungefär två minuter. */
const RUN_MS = 150_000;
const EVENTS_KEEP_DAYS = 30;

const later = (now: Date, minutes: number) => new Date(now.getTime() + minutes * MINUTE);

class LoginNeeded extends Error {}
const isExpired = (error: unknown) =>
  error instanceof Error && error.name === "SessionExpiredError";

/** Loggar in med den sparade inloggningen, kör `fn` och sparar inloggningen om den ändrades. */
async function withCamera<T>(
  orgId: string,
  deps: SmartDeps,
  fn: (client: CameraClient) => Promise<T>,
): Promise<T> {
  const login = await readLogin(orgId);
  const saved = await readSecret(orgId, "session");
  // Eufy kräver en människa: försök aldrig själva (live.ts).
  if (!login || saved.stopp === true) throw new LoginNeeded();
  const session = Object.keys(saved).length > 0 ? saved : null;
  const client = await (deps.open ?? openEufyClient)(login, session);
  let next: object | null = null;
  try {
    const step = await client.login();
    if (step.status !== "ok") {
      next = { stopp: true };
      throw new LoginNeeded();
    }
    return await fn(client);
  } catch (error) {
    if (isExpired(error)) {
      next = { stopp: true };
      throw new LoginNeeded();
    }
    throw error;
  } finally {
    // Också efter ett fel: en förnyad inloggning ska inte behöva göras om.
    next ??= client.session();
    if (next && JSON.stringify(next) !== JSON.stringify(session)) {
      await saveSecretAfter(orgId, "session", next, { login, saved }).catch(() => undefined);
    }
    await client.close().catch(() => undefined);
  }
}

async function takePicture(
  client: CameraClient,
  serial: string,
  deps: SmartDeps,
): Promise<Picture> {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), deps.frameTimeoutMs ?? FRAME_TIMEOUT_MS);
  const none = new Promise<never>((_, reject) => {
    stop.signal.addEventListener("abort", () => reject(new Error("Ingen bild från kameran.")));
  });
  const opening = client.live(serial, stop.signal);
  // Kommer strömmen först efter att vi gett upp ska den ändå stängas.
  const close = () => void opening.then((v) => v.stop()).catch(() => undefined);
  try {
    const frame = await Promise.race([
      none,
      opening.then(
        (video) =>
          new Promise<VideoFrame>((resolve, reject) => {
            video.onEnd(() => reject(new Error("Kameran slutade skicka.")));
            video.onFrame((f) => {
              if (f.keyframe && codecString(f.codec, f.data)) resolve(f);
            });
          }),
      ),
    ]);
    return await decodePicture(frame);
  } finally {
    clearTimeout(timer);
    close();
  }
}

/* --- Raden i databasen --- */

interface Row {
  readonly orgId: string;
  readonly machineId: string;
  readonly code: string;
  readonly name: string;
  readonly serial: string | null;
  readonly timeZone: string;
  readonly watchOn: boolean;
  readonly shelfOn: boolean;
  readonly motionOn: boolean;
  readonly from: string;
  readonly to: string;
  readonly userIds: readonly string[];
  readonly areas: Areas | null;
  readonly reference: string | null;
  readonly candidate: string | null;
  readonly state: SmartState;
  readonly version: number;
}

const COLUMNS = sql`c.organization_id as "orgId", c.machine_id as "machineId", m.code, m.name,
  m.camera_serial as serial, o.timezone as "timeZone", c.watch_on as "watchOn",
  c.shelf_on as "shelfOn", c.motion_on as "motionOn", to_char(c.motion_from, 'HH24:MI') as "from",
  to_char(c.motion_to, 'HH24:MI') as "to", c.motion_user_ids::text[] as "userIds", c.areas,
  c.reference, c.candidate, c.state, c.version`;

async function loadRow(orgId: string, machineId: string): Promise<Row | null> {
  const rows = await getServiceDb().execute(sql`
    select ${COLUMNS} from public.camera_smart c
    join public.machines m on m.organization_id = c.organization_id and m.id = c.machine_id
    join public.organizations o on o.id = c.organization_id
    where c.organization_id = ${orgId}::uuid and c.machine_id = ${machineId}::uuid`);
  return (Array.from(rows)[0] as Row | undefined) ?? null;
}

const toGrid = (text: string) => Uint8Array.from(Buffer.from(text, "base64"));
const fromGrid = (grid: Uint8Array) => Buffer.from(grid).toString("base64");

const rowWhere = (row: Pick<Row, "orgId" | "machineId">) =>
  sql`where organization_id = ${row.orgId}::uuid and machine_id = ${row.machineId}::uuid`;

/** Rörelsens läge: egna nycklar, som en kontroll aldrig skriver. */
async function saveMotion(
  row: Row,
  patch: Pick<SmartState, "motionAt" | "motionFailed" | "noticeAt" | "prov" | "provNu">,
): Promise<void> {
  await getServiceDb().execute(sql`
    update public.camera_smart set state = state || ${JSON.stringify(patch)}::jsonb ${rowWhere(row)}`);
}

/* --- Kontrollen --- */

const watchKey = (machineId: string) => `camera_watch:${machineId}`;
const shelfKey = (machineId: string) => `camera_shelf:${machineId}`;
const loginKey = (machineId: string) => `camera_login:${machineId}`;
const linkOf = (row: Pick<Row, "code">) =>
  `/automater/${encodeURIComponent(row.code.toLowerCase())}#kamera`;

async function lanesOf(row: Row): Promise<EmptyLane[]> {
  const rows = await getServiceDb().execute(sql`
    select l.slot_no as "slotNo", coalesce(t.name, l.name, 'Okänd vara') as name, l.quantity
    from public.vndy_lanes l
    join public.source_machines sm
      on sm.organization_id = l.organization_id and sm.id = l.source_machine_id
    left join public.vndy_products p
      on p.organization_id = l.organization_id and p.data_source_id = l.data_source_id
     and p.product_id = l.product_id
    left join public.titles t on t.organization_id = p.organization_id and t.id = p.title_id
    where l.organization_id = ${row.orgId}::uuid and sm.machine_id = ${row.machineId}::uuid
      and l.quantity > 0 and not l.hidden
    order by l.slot_no`);
  return (Array.from(rows) as { slotNo: number; name: string; quantity: number }[]).map((l) => ({
    slotNo: Number(l.slotNo),
    name: l.name,
    quantity: Number(l.quantity),
  }));
}

async function alertProblem(row: Row, problem: Problem, now: Date) {
  const text = PROBLEM_TEXT[problem];
  const login = problem === "logga-in";
  await raiseAndNotify(
    getServiceDb(),
    {
      organizationId: row.orgId,
      kind: "camera_watch",
      key: login ? loginKey(row.machineId) : watchKey(row.machineId),
      severity: "warning",
      title: `${row.name}: ${text.title}`,
      detail: text.help,
      rule: login
        ? "Eufy vill ha en ny inloggning. Till dess kan Binderlab inte titta på automaten."
        : "Kameravakten jämför automaten med hur den brukar se ut. Flera kontroller i rad visade samma sak.",
      link: linkOf(row),
      now,
    },
    { roles: ["owner", "admin"] },
  );
}

async function alertShelf(row: Row, empty: readonly EmptyLane[], now: Date) {
  const text = shelfText(empty);
  await raiseAndNotify(
    getServiceDb(),
    {
      organizationId: row.orgId,
      kind: "camera_watch",
      key: shelfKey(row.machineId),
      severity: "warning",
      title: `${row.name}: ${text.title}`,
      detail: text.detail,
      rule: "Kameran såg samma fack tomt två gånger i rad, fast Binderlab räknar med packar där.",
      link: linkOf(row),
      now,
    },
    { roles: ["owner", "admin"] },
  );
}

/** Stänger larmen för det som inte är på (längre). */
async function closeUnused(row: Pick<Row, "orgId" | "machineId">, now: Date) {
  const fresh = await loadRow(row.orgId, row.machineId);
  const close = (key: string) => resolveSystemAlert(getServiceDb(), row.orgId, key, now);
  if (!fresh?.watchOn) await close(watchKey(row.machineId));
  if (!fresh?.shelfOn) await close(shelfKey(row.machineId));
  if (!fresh?.watchOn && !fresh?.shelfOn && !fresh?.motionOn) await close(loginKey(row.machineId));
}

/** Läser hyllorna. Ett fack räknas som tomt först när två läsningar i rad säger det. */
async function readShelves(
  row: Row,
  picture: Picture,
  deps: SmartDeps,
  now: Date,
): Promise<SmartState> {
  const reader = deps.reader === undefined ? shelfReader() : deps.reader;
  if (!reader) return {};
  const at = now.toISOString();
  const lanes = await lanesOf(row);
  if (lanes.length === 0) {
    return { shelfAt: at, shelfOk: true, shelfNote: null, maybe: [], empty: [] };
  }
  const jpeg = await jpegOf(picture, 1568, row.areas!.glass);
  const result = await readShelf(row.orgId, jpeg, lanes, reader, now);
  if (result === "budget" || result === "ai") {
    return { shelfAt: at, shelfOk: false, shelfNote: result };
  }
  if (!result.readable) return { shelfAt: at, shelfOk: false, shelfNote: "otydlig" };
  const before = new Set(row.state.maybe ?? []);
  const empty = lanes.filter((l) => result.empty.includes(l.slotNo) && before.has(l.slotNo));
  return { shelfAt: at, shelfOk: true, shelfNote: null, maybe: result.empty, empty };
}

/** Hur länge vi väntar mellan läsningarna, i minuter. */
function shelfGap(state: SmartState, now: boolean): number {
  if (now) return SHELF_MIN_MINUTES;
  // Nya tomma fack läses en gång till efter en timme innan vi säger något.
  const unsure = (state.maybe ?? []).some((n) => !(state.empty ?? []).some((l) => l.slotNo === n));
  if (unsure) return 45;
  const retry = state.shelfOk === false && state.shelfNote !== "budget";
  return (retry ? SHELF_RETRY_HOURS : SHELF_GAP_HOURS) * 60;
}

/**
 * En kontroll. `client` null = kameran gick inte att nå. Allt sparas på en gång, och bara om
 * ingen har ändrat inställningen eller kollat under tiden; annars kastas resultatet.
 */
async function checkMachine(
  row: Row,
  client: CameraClient | null,
  deps: SmartDeps,
  options: { login?: boolean; shelfNow?: boolean } = {},
): Promise<SmartState | null> {
  const now = deps.now ?? new Date();
  const db = getServiceDb();
  let picture: Picture | null = null;
  if (client && row.serial) {
    picture = await takePicture(client, row.serial, deps).catch((error) => {
      if (isExpired(error)) throw error;
      return null;
    });
  }
  const grid = picture ? gridOf(picture) : null;
  const reference = toGrid(row.reference!);
  const problem: Problem | null = options.login
    ? "logga-in"
    : grid
      ? findProblem(reference, grid, row.areas!)
      : "svarar-inte";
  const count = nextStreak(row.state, problem, now);
  let patch: SmartState = { at: now.toISOString(), problem, ...count };
  const sure = problem === "logga-in" || (problem !== null && confirmed(problem, count.streak!));

  let next = problem
    ? later(now, sure ? ALERTED_MINUTES : RECHECK_MINUTES)
    : nextCheck(now, row.timeZone);
  let shelf: SmartState | null = null;
  const last = row.state.shelfAt ? Date.parse(row.state.shelfAt) : 0;
  const gap = shelfGap(row.state, options.shelfNow === true);
  if (picture && !problem && row.shelfOn && now.getTime() - last >= gap * MINUTE) {
    shelf = await readShelves(row, picture, deps, now);
    patch = { ...patch, ...shelf };
    const news = (shelf.maybe ?? []).some((n) => !(row.state.maybe ?? []).includes(n));
    const again = later(now, 60);
    if (news && again < next) next = again;
  }
  const blended = grid && !problem ? fromGrid(blend(reference, grid)) : row.reference;
  const saved = await db.execute(sql`
    update public.camera_smart set state = state || ${JSON.stringify(patch)}::jsonb,
      reference = ${blended}, check_at = ${next.toISOString()}::timestamptz, version = version + 1
    ${rowWhere(row)} and version = ${row.version} returning id`);
  if (Array.from(saved).length === 0) return null;

  if (row.watchOn && sure && problem !== "logga-in") await alertProblem(row, problem!, now);
  if (!problem) await resolveSystemAlert(db, row.orgId, watchKey(row.machineId), now);
  if (problem === "logga-in") await alertProblem(row, problem, now);
  else if (picture) await resolveSystemAlert(db, row.orgId, loginKey(row.machineId), now);
  if (shelf?.empty?.length) await alertShelf(row, shelf.empty, now);
  else if (shelf?.shelfOk) await resolveSystemAlert(db, row.orgId, shelfKey(row.machineId), now);
  // Stängdes funktionen av just nu ska inget larm bli kvar.
  await closeUnused(row, now);
  return patch;
}

/* --- Rörelsenotisen --- */

/** Mottagaren, när den är anmäld nyligen: då räcker den snabba läsningen, utan inloggning. */
function quick(saved: Record<string, unknown>, now: Date): Receiver | null {
  const age = now.getTime() - Date.parse(String(saved.registeredAt));
  return age < REGISTER_HOURS * 60 * MINUTE ? asReceiver(saved) : null;
}

/** Så dags räknas mottagaren som anmäld, när anmälan ska göras om en halvtimme från `now`. */
const retrySoon = (now: Date) => later(now, 30 - REGISTER_HOURS * 60).toISOString();

/**
 * Hämtar händelserna och ger dem till alla automater med notisen på (en mottagare per konto).
 * Oftast läses bara kön hos Google. Några gånger om dagen, och när mottagaren är ny, loggar vi
 * in hos Eufy och anmäler den på nytt. `client` = redan inloggad.
 */
async function pollEvents(
  orgId: string,
  deps: SmartDeps,
  client: CameraClient | null = null,
): Promise<readonly CameraEvent[]> {
  const now = deps.now ?? new Date();
  const login = await readLogin(orgId);
  if (!login) throw new LoginNeeded();
  const saved = await readSecret(orgId, "push");
  const save = (value: object) => saveSecretAfter(orgId, "push", value, { login, saved });

  const readQueue = async (receiver: Receiver, changes: object = {}) => {
    const read = deps.inbox ?? readInbox;
    const got = await read(receiver).catch(async (error) => {
      if (!(error instanceof ReceiverRejected)) throw error;
      // Google nekar ibland av misstag, och det går över på några sekunder.
      await new Promise((resolve) => setTimeout(resolve, deps.retryMs ?? 5_000));
      return read(receiver);
    });
    await giveEvents(orgId, got.events, deps);
    const next = { ...got.receiver, ...changes };
    if (JSON.stringify(next) !== JSON.stringify(receiver)) await save(next);
    return got.events;
  };

  let known: Record<string, unknown> | null = Object.keys(saved).length > 0 ? saved : null;
  const ready = quick(saved, now);
  if (ready) {
    try {
      return await readQueue(ready);
    } catch (error) {
      if (!(error instanceof ReceiverRejected)) throw error;
      // Mottagaren är förbrukad: skapa en ny direkt, om den inte just skapades.
      known = null;
      const age = now.getTime() - Date.parse(String(saved.registeredAt));
      if (age < POLL_RETRY_MINUTES * MINUTE) {
        await save({});
        throw error;
      }
    }
  }

  const listen = (c: CameraClient) => c.events(known, deps.listenMs ?? LISTEN_MS);
  let got: Awaited<ReturnType<CameraClient["events"]>>;
  try {
    got = client ? await listen(client) : await withCamera(orgId, deps, listen);
  } catch (error) {
    if (!known || error instanceof ReceiverRejected) {
      await save({});
      throw error;
    }
    // Anmälan är bara en påminnelse till Eufy. Kön går att läsa ändå, tills vidare.
    const receiver = asReceiver(known);
    if (!receiver) throw error;
    const events = await readQueue(receiver, { registeredAt: retrySoon(now) }).catch(() => null);
    if (!events || error instanceof LoginNeeded || isExpired(error)) throw error;
    return events;
  }
  const ids = await giveEvents(orgId, got.events, deps);
  for (const id of ids) await resolveSystemAlert(getServiceDb(), orgId, loginKey(id), now);
  // Tog Eufy inte emot anmälan försöker vi igen om en halvtimme, inte varje minut.
  const registeredAt = got.registered ? now.toISOString() : retrySoon(now);
  if (!(await save({ ...got.receiver, registeredAt }))) {
    // En annan körning hann spara sin mottagare. Eufy kan ha fått vår sist: anmäl den sparade igen.
    const other = await readSecret(orgId, "push");
    if (asReceiver(other)) {
      const again = { ...other };
      delete again.registeredAt;
      await saveSecretAfter(orgId, "push", again, { login, saved: other });
    }
  }
  return got.events;
}

/** Sparar händelserna på automaterna och skickar notiserna. Svaret är automaterna. */
async function giveEvents(
  orgId: string,
  events: readonly CameraEvent[],
  deps: SmartDeps,
): Promise<string[]> {
  const on = await getServiceDb().execute(sql`select machine_id as id from public.camera_smart
    where organization_id = ${orgId}::uuid and motion_on`);
  const ids = (Array.from(on) as { id: string }[]).map((r) => r.id);
  for (const id of ids) {
    const row = await loadRow(orgId, id);
    if (row?.serial) await handleMotion(row, events, deps);
  }
  return ids;
}

const PROOF = (row: Row): PushPayload => ({
  title: "Provnotis från kameran",
  body: `Så här ser det ut när någon är vid ${row.name}.`,
  url: linkOf(row),
  tag: `kamera-prov-${row.machineId}`,
  severity: "info",
});

/** Provar ljudet, händelserna och notisen mot den riktiga kameran. Sparar bara antal. */
async function selfTest(row: Row, client: CameraClient, deps: SmartDeps): Promise<void> {
  let soundParts = 0;
  let soundSamples = 0;
  let soundCodec: string | null = null;
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 25_000);
  try {
    const audio = await openAudio((samples) => {
      soundSamples += samples.length;
    });
    const video = await client.live(row.serial!, stop.signal);
    video.onAudio((frame) => {
      soundParts++;
      soundCodec = frame.codec;
      audio.push(frame);
    });
    await new Promise((resolve) => setTimeout(resolve, deps.soundMs ?? 10_000));
    video.stop();
    audio.close();
  } catch (error) {
    if (isExpired(error)) throw error;
  } finally {
    clearTimeout(timer);
  }
  const events = await pollEvents(row.orgId, deps, client).catch((error) => {
    if (isExpired(error)) throw error;
    return null;
  });
  const mine = events?.filter((e) => e.serial === row.serial);
  const persons = mine?.filter((e) => e.kind === "person");
  const prov: SelfTest = {
    at: (deps.now ?? new Date()).toISOString(),
    soundParts,
    soundCodec,
    soundSamples,
    events: events?.length ?? null,
    mine: mine?.length ?? null,
    persons: persons?.length ?? null,
    ...(persons ? { stayed: lastStay(persons.map((e) => e.at)) !== null } : {}),
    notice: await notify(row, PROOF(row), deps),
  };
  await saveMotion(row, { prov, provNu: false });
}

const timeIn = (at: Date, timeZone: string) =>
  new Intl.DateTimeFormat("sv-SE", { timeZone, hour: "2-digit", minute: "2-digit" }).format(at);

/**
 * Skickar till telefonerna hos dem som slog på notisen (eller bara `onlyUser`), så länge de är
 * ägare eller admin. Svaret är om någon telefon tog emot den.
 */
async function notify(
  row: Row,
  payload: PushPayload,
  deps: SmartDeps,
  onlyUser: string | null = null,
): Promise<boolean> {
  const sender = deps.sender === undefined ? await getPushSender() : deps.sender;
  if (!sender) return false;
  const db = getServiceDb();
  const devices = Array.from(
    await db.execute(sql`
      select p.id::text as id, p.endpoint, p.p256dh, p.auth_secret as auth
      from public.push_subscriptions p
      join public.memberships m on m.organization_id = p.organization_id and m.user_id = p.user_id
      where p.organization_id = ${row.orgId}::uuid and p.disabled_at is null
        and m.role in ('owner', 'admin')
        and case when ${onlyUser}::uuid is not null then p.user_id = ${onlyUser}::uuid
          else exists (select 1 from public.camera_smart c
            where c.organization_id = p.organization_id and c.machine_id = ${row.machineId}::uuid
              and c.motion_on and p.user_id = any (c.motion_user_ids)) end`),
  ) as unknown as { id: string; endpoint: string; p256dh: string; auth: string }[];
  const results = await Promise.all(
    devices.map(async (d) => ({
      id: d.id,
      out: await sender
        .send(d, payload)
        .catch(() => ({ ok: false as const, gone: false, detail: "fel" })),
    })),
  );
  const gone = results.filter((r) => !r.out.ok && r.out.gone).map((r) => r.id);
  if (gone.length > 0) {
    await db.execute(sql`update public.push_subscriptions set disabled_at = now()
      where id = any (${`{${gone.join(",")}}`}::uuid[])`);
  }
  return results.some((r) => r.out.ok);
}

async function handleMotion(row: Row, events: readonly CameraEvent[], deps: SmartDeps) {
  const now = deps.now ?? new Date();
  const db = getServiceDb();
  const mine = events.filter(
    (e) =>
      e.serial === row.serial &&
      e.at.getTime() <= now.getTime() + 5 * MINUTE &&
      e.at.getTime() > now.getTime() - 24 * 60 * MINUTE &&
      inWindow(e.at, row.from, row.to, row.timeZone),
  );
  /** Den första nya personhändelsen. */
  let fresh = Infinity;
  for (const e of mine) {
    const added = await db.execute(sql`
      insert into public.camera_events (organization_id, machine_id, kind, at)
      values (${row.orgId}::uuid, ${row.machineId}::uuid, ${e.kind}, ${e.at.toISOString()}::timestamptz)
      on conflict do nothing returning id`);
    if (
      // Bara personer kan ge en notis. Annan rörelse syns i listan.
      e.kind === "person" &&
      Array.from(added).length > 0 &&
      now.getTime() - e.at.getTime() <= NOTICE_MAX_AGE_MINUTES * MINUTE
    ) {
      fresh = Math.min(fresh, e.at.getTime());
    }
  }
  const patch = { motionAt: now.toISOString(), motionFailed: false };
  const last = row.state.noticeAt ? Date.parse(row.state.noticeAt) : 0;
  // Den som går förbi ger ingen notis (inte heller om ett äldre besök), bara den som står kvar. Händelserna från förra hämtningen
  // räknas med, så att ett besök mitt emellan två hämtningar inte missas.
  const seen = Number.isFinite(fresh)
    ? Array.from(
        await db.execute(sql`
          select at from public.camera_events
          where organization_id = ${row.orgId}::uuid and machine_id = ${row.machineId}::uuid
            and kind = 'person' and at > ${later(now, -NOTICE_MAX_AGE_MINUTES).toISOString()}::timestamptz`),
      ).map((r) => new Date(String((r as { at: unknown }).at)))
    : [];
  const stay = lastStay(seen);
  if (
    !stay ||
    stay.to.getTime() < fresh ||
    stay.to.getTime() <= last ||
    now.getTime() - last < NOTICE_GAP_MINUTES * MINUTE
  ) {
    await saveMotion(row, patch);
    return;
  }
  const sent = await notify(
    row,
    {
      title: "Någon står vid automaten",
      body: `${row.name} kl. ${timeIn(stay.from, row.timeZone)}. Tryck för att titta live.`,
      url: linkOf(row),
      tag: `kamera-${row.machineId}`,
      severity: "warning",
    },
    deps,
  );
  await saveMotion(row, sent ? { ...patch, noticeAt: now.toISOString() } : patch);
}

/* --- Det schemalagda jobbet --- */

export interface SmartRunResult {
  readonly checked: number;
  readonly polled: number;
  readonly failed: number;
}

/** Kör det som är på tur. Raderna tas en gång (skip locked), så två körningar krockar inte. */
export async function runCameraJobs(deps: SmartDeps = {}): Promise<SmartRunResult> {
  const now = deps.now ?? new Date();
  const at = now.toISOString();
  const db = getServiceDb();
  const stopAt = Date.now() + (deps.runMs ?? RUN_MS);
  // Har alla som ville ha notisen slutat vara ägare eller admin hämtas inga händelser mer.
  await db.execute(sql`
    update public.camera_smart c set motion_on = false, motion_user_ids = '{}'
    where motion_on and motion_at <= ${at}::timestamptz and not exists (
      select 1 from public.memberships m where m.organization_id = c.organization_id
        and m.role in ('owner', 'admin') and m.user_id = any (c.motion_user_ids))`);
  const claimed = Array.from(
    await db.execute(sql`
      with due as (
        select id, (watch_on or shelf_on) and check_at <= ${at}::timestamptz as "check",
               motion_on and motion_at <= ${at}::timestamptz as poll
        from public.camera_smart
        where ((watch_on or shelf_on) and check_at <= ${at}::timestamptz)
           or (motion_on and motion_at <= ${at}::timestamptz)
        order by least(check_at, motion_at) limit 8 for update skip locked
      )
      update public.camera_smart c
      set check_at = case when d."check" then ${later(now, RECHECK_MINUTES).toISOString()}::timestamptz else c.check_at end,
          motion_at = case when d.poll then ${later(now, 4.5).toISOString()}::timestamptz else c.motion_at end
      from due d where d.id = c.id
      returning c.organization_id as "orgId", c.machine_id as "machineId", d."check", d.poll`),
  ) as { orgId: string; machineId: string; check: boolean; poll: boolean }[];

  let failed = 0;
  // Händelserna först, och nästa hämtning bestäms direkt: en lång kontroll får inte fördröja
  // notisen (nästa körning hämtar händelser medan den här tittar på automaten).
  const polls = claimed.filter((c) => c.poll);
  for (const orgId of new Set(polls.map((c) => c.orgId))) {
    let error: unknown = null;
    await pollEvents(orgId, deps).catch((e) => {
      error = e;
    });
    const login = error instanceof LoginNeeded;
    if (error && !login)
      console.error("[kamera] händelser", error instanceof Error ? error.name : "fel");
    for (const c of polls.filter((x) => x.orgId === orgId)) {
      const row = await loadRow(orgId, c.machineId);
      if (!row) continue;
      if (error && row.serial) {
        failed++;
        await saveMotion(row, { motionFailed: true });
        if (login) await alertProblem(row, "logga-in", now);
      }
      const soon = nextPoll(now, row.from, row.to, row.timeZone);
      const wait = later(now, POLL_RETRY_MINUTES);
      const next =
        error && !quick(await readSecret(orgId, "push"), now) && soon < wait ? wait : soon;
      await db.execute(sql`update public.camera_smart set motion_at = ${next.toISOString()}::timestamptz
        ${rowWhere(row)}`);
    }
  }
  for (const orgId of new Set(claimed.filter((c) => c.check).map((c) => c.orgId))) {
    const jobs = [];
    for (const c of claimed.filter((x) => x.orgId === orgId && x.check)) {
      const row = await loadRow(orgId, c.machineId);
      if (row?.serial) jobs.push({ ...c, row });
    }
    const checks = jobs.filter((j) => j.row.areas && j.row.reference);
    if (checks.length === 0) continue;
    const left = new Set(checks);
    let login = false;
    try {
      if (Date.now() < stopAt) {
        await withCamera(orgId, deps, async (client) => {
          for (const j of checks) {
            if (Date.now() >= stopAt) break;
            let row = (await loadRow(orgId, j.machineId)) ?? j.row;
            const proving = row.state.provNu === true;
            if (proving) {
              await selfTest(row, client, deps);
              row = (await loadRow(orgId, j.machineId)) ?? row;
            }
            if (row.areas && row.reference) {
              const state = await checkMachine(row, client, deps, { shelfNow: proving });
              if (state?.problem === "svarar-inte") failed++;
            }
            left.delete(j);
          }
        });
      }
    } catch (error) {
      login = error instanceof LoginNeeded;
      if (!login) console.error("[kamera] jobbet", error instanceof Error ? error.name : "fel");
    }
    for (const j of left) {
      if (Date.now() >= stopAt && !login) {
        // Hanns inte med: först i kön nästa gång.
        await db.execute(sql`update public.camera_smart set check_at = ${at}::timestamptz
          ${rowWhere(j.row)}`);
        continue;
      }
      failed++;
      await checkMachine(j.row, null, deps, { login });
    }
  }
  if (claimed.some((c) => c.poll)) {
    await db.execute(sql`delete from public.camera_events
      where at < ${at}::timestamptz - make_interval(days => ${EVENTS_KEEP_DAYS})`);
  }
  return {
    checked: claimed.filter((c) => c.check).length,
    polled: claimed.filter((c) => c.poll).length,
    failed,
  };
}

/* --- Sidan --- */

const area = z
  .object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() })
  .refine(validArea);
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
export const smartInput = z.discriminatedUnion("do", [
  /** En ny bild att ställa in rutorna på. */
  z.object({ do: z.literal("bild") }),
  /** Så här ska det se ut: rutorna, med den senaste bilden som det normala. */
  z.object({
    do: z.literal("rutor"),
    areas: z.object({ screen: area, glass: area }),
    /** Det som ska slås på samtidigt (första gången). */
    on: z.enum(["vakt", "hyllor"]).nullable(),
  }),
  z.object({ do: z.literal("vakt"), on: z.boolean() }),
  z.object({ do: z.literal("hyllor"), on: z.boolean() }),
  z.object({ do: z.literal("rorelse"), on: z.boolean(), from: time, to: time }),
  z.object({ do: z.literal("kolla") }),
  /** En provnotis till mina egna telefoner. */
  z.object({ do: z.literal("prov") }),
]);
export type SmartInput = z.infer<typeof smartInput>;

export type SmartReply =
  | { readonly ok: true; readonly view: SmartView; readonly image?: string }
  | { readonly ok: false; readonly error: string };

export async function loadSmartFor(
  viewer: Viewer,
  machineId: string,
  deps: Pick<SmartDeps, "reader"> = {},
): Promise<SmartView> {
  await cameraStateFor(viewer, machineId);
  const orgId = viewer.organization.id;
  const [found, events, device] = await withUserDbFor(viewer.user, async (tx) => [
    Array.from(
      await tx.execute(sql`select watch_on, shelf_on, areas,
          motion_on and ${viewer.user.userId}::uuid = any (motion_user_ids) as motion_on, reference is not null as ready,
          to_char(motion_from, 'HH24:MI') as f, to_char(motion_to, 'HH24:MI') as t, state
        from public.camera_smart
        where organization_id = ${orgId}::uuid and machine_id = ${machineId}::uuid`),
    )[0] as
      | {
          watch_on: boolean;
          shelf_on: boolean;
          motion_on: boolean;
          areas: Areas | null;
          ready: boolean;
          f: string;
          t: string;
          state: SmartState;
        }
      | undefined,
    Array.from(
      await tx.execute(sql`select kind, at from public.camera_events
        where organization_id = ${orgId}::uuid and machine_id = ${machineId}::uuid
        order by at desc limit 5`),
    ) as { kind: "person" | "motion"; at: Date | string }[],
    Array.from(
      await tx.execute(sql`select 1 from public.push_subscriptions
        where organization_id = ${orgId}::uuid and user_id = ${viewer.user.userId}::uuid
          and disabled_at is null limit 1`),
    ).length > 0,
  ]);
  return {
    watch: found?.watch_on ?? false,
    shelf: found?.shelf_on ?? false,
    motion: { on: found?.motion_on ?? false, from: found?.f ?? "22:00", to: found?.t ?? "07:00" },
    areas: found?.areas ?? null,
    ready: Boolean(found?.ready && found.areas),
    state: found?.state ?? {},
    events: events.map((e) => ({ kind: e.kind, at: new Date(e.at).toISOString() })),
    hasDevice: device,
    canRead: (deps.reader === undefined ? shelfReader() : deps.reader) !== null,
  };
}

const NO_CAMERA = "Kameran svarade inte. Kontrollera att den har ström och wifi, och försök igen.";
const LOGIN = "Eufy vill att du loggar in igen. Tryck på Byt konto.";

export async function changeSmartFor(
  viewer: Viewer,
  machineId: string,
  input: SmartInput,
  deps: SmartDeps = {},
): Promise<SmartReply> {
  const camera = await cameraStateFor(viewer, machineId);
  if (!camera.connected || !camera.serial) return { ok: false, error: "Koppla kameran först." };
  const orgId = viewer.organization.id;
  const userId = viewer.user.userId;
  const now = deps.now ?? new Date();
  const db = getServiceDb();
  await db.execute(sql`insert into public.camera_smart (organization_id, machine_id, created_by)
    values (${orgId}::uuid, ${machineId}::uuid, ${userId}::uuid) on conflict do nothing`);
  const row = (await loadRow(orgId, machineId))!;
  const where = sql`where organization_id = ${orgId}::uuid and machine_id = ${machineId}::uuid`;
  const done = async (image?: string): Promise<SmartReply> => ({
    ok: true,
    view: await loadSmartFor(viewer, machineId, deps),
    ...(image ? { image } : {}),
  });
  const setUp = row.areas !== null && row.reference !== null;

  try {
    switch (input.do) {
      case "bild": {
        const picture = await withCamera(orgId, deps, (c) => takePicture(c, row.serial!, deps));
        await db.execute(
          sql`update public.camera_smart set candidate = ${fromGrid(gridOf(picture))} ${where}`,
        );
        const jpeg = await jpegOf(picture, 1280);
        return await done(`data:image/jpeg;base64,${jpeg.toString("base64")}`);
      }
      case "rutor": {
        if (!row.candidate) return { ok: false, error: "Hämta en bild först." };
        // Nytt utgångsläge: det gamla problemet och de gamla facken gäller inte längre.
        await db.execute(sql`update public.camera_smart
          set areas = ${JSON.stringify(input.areas)}::jsonb, reference = candidate, candidate = null,
              watch_on = watch_on or ${input.on === "vakt"},
              shelf_on = shelf_on or ${input.on === "hyllor"},
              state = state || ${JSON.stringify({ at: now.toISOString(), problem: null, streak: 0, maybe: [], empty: [] })}::jsonb,
              check_at = ${(input.on === "hyllor" ? now : nextCheck(now, row.timeZone)).toISOString()}::timestamptz,
              version = version + 1 ${where}`);
        await resolveSystemAlert(db, orgId, watchKey(machineId), now);
        await resolveSystemAlert(db, orgId, shelfKey(machineId), now);
        return await done();
      }
      case "vakt":
      case "hyllor": {
        if (input.on && !setUp) return { ok: false, error: "Ställ in rutorna först." };
        const column = input.do === "vakt" ? sql`watch_on` : sql`shelf_on`;
        // Börjar om från noll, och tittar så fort som möjligt.
        const start =
          input.do === "vakt"
            ? { at: null, problem: null, streak: 0 }
            : { empty: [], maybe: [], shelfNote: null };
        await db.execute(sql`update public.camera_smart
          set ${column} = ${input.on}, state = state || ${JSON.stringify(start)}::jsonb,
              check_at = case when ${input.on} then ${now.toISOString()}::timestamptz else check_at end,
              version = version + 1 ${where}`);
        await closeUnused(row, now);
        return await done();
      }
      case "rorelse": {
        // De andra som har notisen på, om de fortfarande är ägare eller admin.
        const others = sql`array(select m.user_id from public.memberships m
          where m.organization_id = camera_smart.organization_id and m.role in ('owner', 'admin')
            and m.user_id = any (motion_user_ids) and m.user_id <> ${userId}::uuid)`;
        if (!input.on) {
          // Bara min egen notis: en annan ägare kan ha sin kvar.
          await db.execute(sql`update public.camera_smart
            set motion_user_ids = ${others}, motion_on = cardinality(${others}) > 0 ${where}`);
          await closeUnused(row, now);
          return await done();
        }
        // Provar direkt att händelserna går att nå, i stället för att upptäcka det i natt.
        if (!row.motionOn) await pollEvents(orgId, deps);
        await db.execute(sql`update public.camera_smart
          set motion_on = true, motion_from = ${input.from}::time, motion_to = ${input.to}::time,
              motion_user_ids = array_append(${others}, ${userId}::uuid),
              motion_at = ${nextPoll(now, input.from, input.to, row.timeZone).toISOString()}::timestamptz
          ${where}`);
        if (!row.motionOn)
          await saveMotion(row, { motionAt: now.toISOString(), motionFailed: false });
        return await done();
      }
      case "prov": {
        const sent = await notify(row, PROOF(row), deps, userId);
        return sent
          ? await done()
          : {
              ok: false,
              error:
                "Ingen telefon tog emot notisen. Slå på notiser under Drift, Larm, och prova igen.",
            };
      }
      case "kolla": {
        if (!setUp) return { ok: false, error: "Ställ in rutorna först." };
        await withCamera(orgId, deps, (c) => checkMachine(row, c, deps, { shelfNow: true }));
        return await done();
      }
    }
  } catch (error) {
    if (error instanceof LoginNeeded) return { ok: false, error: LOGIN };
    console.error("[kamera] smart", input.do, error instanceof Error ? error.name : "fel");
    return {
      ok: false,
      error:
        input.do === "rorelse"
          ? "Det gick inte att ta emot kamerans händelser. Försök igen om en stund."
          : NO_CAMERA,
    };
  }
}
