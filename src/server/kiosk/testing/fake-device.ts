/**
 * Låtsasautomat för Binderlab Automat: en riktig P-256-nyckel, riktiga signaturer och samma
 * anrop som Android-appen gör (docs/automat-api.md). Används av databastesterna
 * (test/db/automat-routes.test.ts, routerna anropas direkt via `handler`) och av
 * scripts/dev/fake-automat.ts mot en lokal server (`baseUrl`).
 *
 * Ingen serverkod här (bara ./signature.ts), så att skriptet kan köras utanför Next.
 */

import { generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from "node:crypto";

import {
  canonical,
  HEADER_DEVICE,
  HEADER_NONCE,
  HEADER_SIGNATURE,
  HEADER_TIMESTAMP,
  PAIR_DEVICE_ID,
  sha256Hex,
} from "../signature";

export type FakeEventKind =
  | "order"
  | "refill"
  | "count"
  | "waste"
  | "slot_stop"
  | "slot_start"
  | "machine_stop"
  | "machine_start"
  | "fault"
  | "review_local"
  | "command_result"
  | "boot"
  | "price_changed"
  | "product_changed"
  | "ota_downloaded"
  | "ota_installing"
  | "ota_installed"
  | "ota_rolled_back"
  | "ota_failed";

export interface FakeEvent {
  seq: number;
  eventId: string;
  kind: FakeEventKind;
  occurredAt: number;
  payload: Record<string, unknown>;
}

export interface FakeResponse<T = Record<string, unknown>> {
  readonly status: number;
  readonly body: T;
  readonly headers: Headers;
}

export interface FakeDeviceOptions {
  /** Servern (t.ex. http://localhost:3000). Utan handler går anropen med fetch. */
  readonly baseUrl?: string;
  /** Anropen direkt till en hanterare (routerna i tester). */
  readonly handler?: (req: Request) => Promise<Response>;
  /** Enhetens klocka (ms). Standard Date.now. */
  readonly clock?: () => number;
  /** IP-adressen i x-real-ip (tester: egen räknare per enhet). */
  readonly ip?: string;
  /** Första seq som automaten skickar (nextSeq vid kopplingen). */
  readonly nextSeq?: number;
  readonly appVersion?: string;
  readonly mode?: "SIMULATOR" | "REAL";
}

export interface FakeDevice {
  readonly publicKeyB64: string;
  deviceId: string | null;
  keyCode: string | null;
  /** Skillnaden mot serverns klocka som enheten lärt sig av ett 401 med serverTime. */
  clockOffsetMs: number;
  nextSeq: number;
  /** En händelse med nästa seq (ökar räknaren). */
  event(kind: FakeEventKind, payload?: Record<string, unknown>, at?: number): FakeEvent;
  pair(code: string, opts?: { label?: string }): Promise<FakeResponse>;
  heartbeat(body?: Record<string, unknown>): Promise<FakeResponse>;
  send(events: readonly FakeEvent[], sentAtMs?: number): Promise<FakeResponse>;
  pullConfig(have?: number): Promise<FakeResponse>;
  ack(
    revision: number,
    fingerprint: string,
    opts?: {
      status?: "applied" | "rejected";
      commands?: Array<{
        id: string;
        status: "applied" | "conflict";
        quantityAfter?: number | null;
      }>;
      decisions?: Array<{ orderRef: string; applied: true }>;
      reason?: string;
    },
  ): Promise<FakeResponse>;
  /** GET /commands (B.3). */
  commands(): Promise<FakeResponse>;
  /** POST /commands: automatens svar. */
  commandResults(results: ReadonlyArray<Record<string, unknown>>): Promise<FakeResponse>;
  /** GET /release (B.7). */
  release(): Promise<FakeResponse>;
  /** Ett godtyckligt signerat anrop (för attacktester: ändra efter signering med `tamper`). */
  request(
    method: "GET" | "POST",
    pathAndQuery: string,
    body?: unknown,
    opts?: {
      deviceId?: string;
      ts?: number;
      nonce?: string;
      tamper?: (r: {
        url: string;
        headers: Record<string, string>;
        body: string | undefined;
      }) => void;
    },
  ): Promise<FakeResponse>;
}

export function createFakeDevice(options: FakeDeviceOptions = {}): FakeDevice {
  if (!options.handler && !options.baseUrl) {
    throw new Error("Ange baseUrl eller handler.");
  }
  const baseUrl = (options.baseUrl ?? "http://automat.test").replace(/\/+$/, "");
  const clock = options.clock ?? (() => Date.now());
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spki = publicKey.export({ format: "der", type: "spki" });
  const key: KeyObject = privateKey;

  const device: FakeDevice = {
    publicKeyB64: Buffer.from(spki).toString("base64"),
    deviceId: null,
    keyCode: null,
    clockOffsetMs: 0,
    nextSeq: options.nextSeq ?? 1,

    event(kind, payload = {}, at) {
      const seq = device.nextSeq;
      device.nextSeq += 1;
      return { seq, eventId: randomUUID(), kind, occurredAt: at ?? clock(), payload };
    },

    async request(method, pathAndQuery, body, opts = {}) {
      const text = body === undefined ? undefined : JSON.stringify(body);
      const ts = opts.ts ?? clock() + device.clockOffsetMs;
      const nonce = opts.nonce ?? randomBytes(18).toString("base64url");
      const deviceId = opts.deviceId ?? device.deviceId ?? PAIR_DEVICE_ID;
      const signed = canonical({
        method,
        pathAndQuery,
        ts,
        nonce,
        bodySha256: sha256Hex(text ?? ""),
        deviceId,
      });
      const signature = sign("sha256", Buffer.from(signed, "utf8"), {
        key,
        dsaEncoding: "der",
      }).toString("base64");
      const headers: Record<string, string> = {
        [HEADER_DEVICE]: deviceId,
        [HEADER_TIMESTAMP]: String(ts),
        [HEADER_NONCE]: nonce,
        [HEADER_SIGNATURE]: signature,
      };
      if (text !== undefined) headers["content-type"] = "application/json";
      if (options.ip) headers["x-real-ip"] = options.ip;
      const r = { url: `${baseUrl}${pathAndQuery}`, headers, body: text };
      opts.tamper?.(r);
      const req = new Request(r.url, { method, headers: r.headers, body: r.body });
      const res = options.handler ? await options.handler(req) : await fetch(req);
      const raw = await res.text();
      let parsed: Record<string, unknown> = {};
      try {
        parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      } catch {
        parsed = { raw };
      }
      // Fel klocka: spara skillnaden (som appen gör) så att nästa anrop signeras rätt.
      if (res.status === 401 && typeof parsed.serverTime === "number") {
        device.clockOffsetMs = parsed.serverTime - clock();
      }
      return { status: res.status, body: parsed, headers: res.headers };
    },

    async pair(code, opts = {}) {
      const res = await device.request(
        "POST",
        "/api/automat/v1/pair",
        {
          code,
          publicKey: device.publicKeyB64,
          appVersion: options.appVersion ?? "1.0.0-test",
          mode: options.mode ?? "SIMULATOR",
          deviceLabel: opts.label ?? "Låtsasautomat",
          nextSeq: device.nextSeq,
        },
        { deviceId: PAIR_DEVICE_ID },
      );
      if (res.status === 201) {
        device.deviceId = String(res.body.deviceId);
        device.keyCode = String(res.body.keyCode);
      }
      return res;
    },

    heartbeat(body = {}) {
      return device.request("POST", "/api/automat/v1/heartbeat", {
        appVersion: options.appVersion ?? "1.0.0-test",
        mode: options.mode ?? "SIMULATOR",
        latch: { vend: null, payment: null },
        lastFault: null,
        outboxLen: 0,
        lastSeq: device.nextSeq - 1,
        appliedRevision: null,
        uptimeS: 60,
        ...body,
      });
    },

    send(events, sentAtMs) {
      return device.request("POST", "/api/automat/v1/events", {
        sentAtMs: sentAtMs ?? clock() + device.clockOffsetMs,
        events,
      });
    },

    commands() {
      return device.request("GET", "/api/automat/v1/commands");
    },

    commandResults(results) {
      return device.request("POST", "/api/automat/v1/commands", { results });
    },

    release() {
      return device.request("GET", "/api/automat/v1/release");
    },

    pullConfig(have = 0) {
      return device.request("GET", `/api/automat/v1/config?have=${have}`);
    },

    ack(revision, fingerprint, opts = {}) {
      return device.request("POST", "/api/automat/v1/config/ack", {
        revision,
        fingerprint,
        status: opts.status ?? "applied",
        ...(opts.reason ? { reason: opts.reason } : {}),
        commands: opts.commands ?? [],
        decisions: opts.decisions ?? [],
      });
    },
  };
  return device;
}

/** Dirigerar ett anrop till rätt route (för tester som anropar routerna direkt). */
export function routeDispatcher(
  routes: Record<string, (req: Request) => Promise<Response>>,
): (req: Request) => Promise<Response> {
  return async (req) => {
    const key = `${req.method} ${new URL(req.url).pathname}`;
    const route = routes[key];
    if (!route) return Response.json({ error: `Ingen route: ${key}` }, { status: 404 });
    return route(req);
  };
}
