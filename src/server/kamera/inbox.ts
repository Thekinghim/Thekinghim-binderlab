/**
 * Läser kamerans händelser direkt ur mottagarens kö hos Google (FCM, samma protokoll som
 * paketet i eufy.ts använder), utan att starta kamerapaketet och utan att logga in hos Eufy.
 * Det tar någon sekund i stället för tio, så det går att göra varje minut.
 *
 * Mottagaren (konto och nyckel hos Google) skapas och anmäls till Eufy av eufy.ts. Loggar
 * aldrig: meddelandena och mottagaren är kontots.
 */

import "server-only";

import type { Duplex } from "node:stream";
import tls from "node:tls";

import { eventKind, eventTime, ReceiverRejected, type CameraEvent } from "./eufy";

const HOST = "mtalk.google.com";
const PORT = 5228;
const VERSION = 41;
const LOGIN_REQUEST = 2;
const LOGIN_RESPONSE = 3;
const CLOSE = 4;
const DATA_MESSAGE = 8;
const MAX_MESSAGE = 1024 * 1024;

export interface InboxDeps {
  /** En öppen, krypterad förbindelse. Testerna ger en egen. */
  readonly connect?: () => Duplex;
  /** Så lång tystnad efter inloggningen betyder att kön är tom. */
  readonly quietMs?: number;
  /** Längsta tiden totalt. */
  readonly maxMs?: number;
}

export interface Receiver {
  readonly creds: { readonly androidId: string; readonly securityToken: string };
  /** Meddelanden vi har läst men inte kvitterat. Kvitteras vid nästa läsning. */
  readonly persistentIds: readonly string[];
}

export function asReceiver(saved: object): Receiver | null {
  const { creds, persistentIds } = saved as { creds?: unknown; persistentIds?: unknown };
  const { androidId, securityToken } = (creds ?? {}) as Record<string, unknown>;
  if (typeof androidId !== "string" || !/^\d{1,20}$/.test(androidId)) return null;
  if (typeof securityToken !== "string" || !securityToken) return null;
  if (!Array.isArray(persistentIds)) return null;
  return saved as Receiver;
}

/* --- Protobuf: bara de fält som behövs --- */

function varint(value: number): number[] {
  const out: number[] = [];
  let v = value;
  while (v > 127) {
    out.push((v & 127) | 128);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return out;
}
const number = (field: number, value: number) =>
  Buffer.from([...varint(field * 8), ...varint(value)]);
function bytes(field: number, value: string | Buffer): Buffer {
  const body = typeof value === "string" ? Buffer.from(value, "utf8") : value;
  return Buffer.concat([Buffer.from([...varint(field * 8 + 2), ...varint(body.length)]), body]);
}

type Fields = Map<number, (Buffer | number)[]>;

/** Talet på platsen, eller null när det inte har kommit helt än. */
function readVarint(data: Buffer, start: number): { value: number; at: number } | null {
  let value = 0;
  let scale = 1;
  for (let at = start; at < data.length && at < start + 10; at++) {
    value += (data[at]! & 127) * scale;
    if (data[at]! < 128) return { value, at: at + 1 };
    scale *= 128;
  }
  if (data.length >= start + 10) throw new Error("Trasigt svar från händelsetjänsten.");
  return null;
}

function decode(data: Buffer): Fields {
  const fields: Fields = new Map();
  const broken = () => new Error("Trasigt svar från händelsetjänsten.");
  let at = 0;
  while (at < data.length) {
    const key = readVarint(data, at);
    if (!key) throw broken();
    at = key.at;
    const wire = key.value % 8;
    let value: Buffer | number = 0;
    if (wire === 0 || wire === 2) {
      const n = readVarint(data, at);
      if (!n) throw broken();
      at = n.at;
      value = n.value;
      if (wire === 2) {
        if (at + n.value > data.length) throw broken();
        value = data.subarray(at, at + n.value);
        at += n.value;
      }
    } else if (wire === 1 || wire === 5) {
      at += wire === 1 ? 8 : 4;
    } else throw broken();
    const field = Math.floor(key.value / 8);
    fields.set(field, [...(fields.get(field) ?? []), value]);
  }
  return fields;
}

const textOf = (fields: Fields, field: number): string | undefined => {
  const v = fields.get(field)?.at(-1);
  return Buffer.isBuffer(v) ? v.toString("utf8") : undefined;
};

function loginRequest({ creds, persistentIds }: Receiver): Buffer {
  const body = Buffer.concat([
    bytes(1, "chrome-63.0.3234.0"),
    bytes(2, "mcs.android.com"),
    bytes(3, creds.androidId),
    bytes(4, creds.androidId),
    bytes(5, creds.securityToken),
    bytes(6, `android-${BigInt(creds.androidId).toString(16)}`),
    bytes(8, Buffer.concat([bytes(1, "new_vc"), bytes(2, "1")])),
    ...persistentIds.map((id) => bytes(10, id)),
    number(12, 0),
    number(14, 1),
    number(16, 2),
    number(17, 1),
  ]);
  return Buffer.concat([Buffer.from([VERSION, LOGIN_REQUEST, ...varint(body.length)]), body]);
}

/** Delar upp svaret i meddelanden, oavsett var nätet klippte det. */
function createReader(onMessage: (tag: number, body: Buffer) => void) {
  let data: Buffer = Buffer.alloc(0);
  let started = false;
  return (chunk: Buffer): void => {
    data = Buffer.concat([data, chunk]);
    if (!started) {
      if (data.length < 1) return;
      if (data[0]! < 38) throw new Error("Okänd version av händelsetjänsten.");
      data = data.subarray(1);
      started = true;
    }
    while (data.length >= 2) {
      const size = readVarint(data, 1);
      if (!size) return;
      if (size.value > MAX_MESSAGE) throw new Error("För stort svar från händelsetjänsten.");
      if (data.length < size.at + size.value) return;
      const tag = data[0]!;
      const body = data.subarray(size.at, size.at + size.value);
      data = data.subarray(size.at + size.value);
      onMessage(tag, body);
    }
  };
}

/* --- Händelsen --- */

type Level = Record<string, unknown>;
const isObject = (v: unknown): v is Level => typeof v === "object" && v !== null;
const filled = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Kameran, sorten och tiden ur ett meddelande. Uppgifterna kan ligga i flera lager. */
function eventOf(message: Fields): CameraEvent | null {
  const envelope: Level = {};
  for (const entry of message.get(7) ?? []) {
    if (!Buffer.isBuffer(entry)) continue;
    const pair = decode(entry);
    const key = textOf(pair, 1);
    const value = textOf(pair, 2);
    if (key === undefined || value === undefined) continue;
    envelope[key] =
      key === "payload"
        ? parseJson(Buffer.from(value, "base64").toString("utf8").split("\0")[0]!)
        : value;
  }
  const levels: Level[] = [envelope];
  for (let i = 0; i < 5; i++) {
    const inner = levels[0]!.payload;
    const next = typeof inner === "string" ? parseJson(inner) : inner;
    if (!isObject(next)) break;
    levels.unshift(next);
  }
  const deepest = levels[0]!;
  const kind = eventKind(deepest.event_type ?? deepest.a);
  const serial =
    levels.map((l) => l.device_sn).find(filled) ??
    [deepest.s, ...levels.map((l) => l.station_sn)].find(filled);
  const at = eventTime(
    deepest.trigger_time,
    deepest.event_time,
    deepest.create_time,
    message.get(18)?.at(-1),
  );
  return kind && serial && at ? { serial, kind, at } : null;
}

/** Tömmer kön. Kastar när tjänsten inte svarar; då ligger händelserna kvar till nästa gång. */
export async function readInbox(
  receiver: Receiver,
  deps: InboxDeps = {},
): Promise<{ events: CameraEvent[]; receiver: Receiver }> {
  const quietMs = deps.quietMs ?? 1_500;
  const socket = deps.connect?.() ?? tls.connect({ host: HOST, port: PORT, servername: HOST });
  const events: CameraEvent[] = [];
  const read: string[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let quiet: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      let ready = false;
      // Bryts förbindelsen efter inloggningen har vi ändå det som hann komma.
      const end = (error: Error) => (ready ? resolve() : reject(error));
      timer = setTimeout(
        () => end(new Error("Händelsetjänsten svarade inte.")),
        deps.maxMs ?? 10_000,
      );
      const wait = () => {
        clearTimeout(quiet);
        quiet = setTimeout(resolve, quietMs);
      };
      const reader = createReader((tag, body) => {
        if (tag === LOGIN_RESPONSE) {
          if (decode(body).has(3)) return reject(new ReceiverRejected());
          ready = true;
          wait();
        } else if (tag === DATA_MESSAGE) {
          const message = decode(body);
          const event = eventOf(message);
          const id = textOf(message, 9);
          if (id) read.push(id);
          if (event) events.push(event);
          if (ready) wait();
        } else if (tag === CLOSE) end(new Error("Händelsetjänsten stängde."));
      });
      socket.on("data", (chunk: Buffer) => {
        try {
          reader(chunk);
        } catch (error) {
          reject(error as Error);
        }
      });
      socket.on("error", () => end(new Error("Händelsetjänsten gick inte att nå.")));
      socket.on("close", () => end(new Error("Händelsetjänsten stängde.")));
      socket.write(loginRequest(receiver));
    });
  } finally {
    clearTimeout(timer);
    clearTimeout(quiet);
    socket.destroy();
  }
  // Inloggningen kvitterade de gamla. De nya kvitteras nästa gång, när de är sparade.
  return { events, receiver: { ...receiver, persistentIds: read } };
}
