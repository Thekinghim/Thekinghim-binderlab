/**
 * Låtsas-Vndy (integrations-API v1) för tester: en HTTP-server på 127.0.0.1 med samma former
 * som Vndys riktiga svar (fångade 2026-12-06, docs/vndy-api.md):
 *
 *   GET /api/v1/me, /machines, /machines/:id/slots, /diagnostics, /transactions
 *   (status=settled|unsettled|all, since, before=<createdAt>,<tradeNo>, limit; nyast först).
 *   PUT /api/v1/machines/:id/slots/:slotNo/stock med {quantity, expectedQuantity}: 409 när
 *   det gamla antalet inte stämmer (som Vndys "med det gamla värdet").
 *
 * Fel token ger 401, en automat utanför token 404 JSON och en okänd adress Express-404 (HTML).
 * `writes: "missing"` låter skrivadressen saknas (som om Vndy inte har den). Testerna anropar
 * aldrig riktiga Vndy.
 */

import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeVndyMachine {
  id: string;
  location?: string;
  status?: string;
  connected?: boolean;
  lastSeen?: number;
  vmNumber?: string | null;
  isSimulated?: boolean;
}

export interface FakeVndySlot {
  slotNo: number;
  /** null: Vndy skickar inget antal för facket. */
  quantity: number | null;
  productId: string | null;
  name: string | null;
  category?: string | null;
  price?: number | null;
  hidden?: boolean;
  available?: boolean;
}

export interface FakeVndyItem {
  slotNo: number;
  productId: string;
  name: string;
  category?: string;
  price: number;
  finalPrice?: number;
  quantity?: number;
}

export interface FakeVndyTransaction {
  tradeNo: string;
  status: string;
  paymentMethod?: string;
  createdAt: number;
  completedAt?: number | null;
  totalAmount: number;
  discount?: number;
  items: FakeVndyItem[];
  /** NEEDS_REFUND (admin-fälten): pack som lämnades ut. */
  unitsDelivered?: number;
  deliveredAny?: boolean;
}

export interface FakeVndyCall {
  readonly method: string;
  readonly path: string;
  readonly query: Record<string, string>;
  readonly body: unknown;
}

export interface FakeVndy {
  /** Bas-adressen som klienten får (…/api/v1). */
  readonly baseUrl: string;
  readonly machines: FakeVndyMachine[];
  readonly slots: Map<string, FakeVndySlot[]>;
  readonly transactions: Map<string, FakeVndyTransaction[]>;
  readonly diagnostics: Map<string, Record<string, unknown>>;
  readonly calls: FakeVndyCall[];
  /** Svara med den här statusen på allt (t.ex. 429 eller 500). */
  failWith: number | null;
  /** "ok" (standard) eller "missing" (skrivadressen finns inte, Express-404). */
  writes: "ok" | "missing";
  /** Ett köp sker i facket strax före nästa skrivning (ger 409 en gång). */
  sellBeforeNextWrite: { machineId: string; slotNo: number } | null;
  close(): Promise<void>;
}

const SCOPES = [
  "machines:read",
  "slots:read",
  "transactions:read",
  "issues:read",
  "diagnostics:read",
  "reports:read",
  "slots:write:stock",
  "slots:write:par",
  "events:read",
];

/** Hela facket som Vndy skriver det (16 nycklar). */
function slotJson(s: FakeVndySlot) {
  return {
    slotNo: s.slotNo,
    available: s.available ?? true,
    quantity: s.quantity,
    label: null,
    productId: s.productId,
    name: s.name,
    category: s.category ?? null,
    price: s.price ?? null,
    slotPrice: null,
    productPrice: s.price ?? null,
    slotRow: null,
    slotCol: null,
    slotWidth: 1,
    hidden: s.hidden ?? false,
    imageUrl: null,
    image: null,
  };
}

function txJson(t: FakeVndyTransaction) {
  return {
    tradeNo: t.tradeNo,
    status: t.status,
    paymentMethod: t.paymentMethod ?? "terminal",
    createdAt: t.createdAt,
    completedAt: t.completedAt ?? null,
    totalAmount: t.totalAmount,
    originalTotal: t.totalAmount + (t.discount ?? 0),
    discount: t.discount ?? 0,
    items: t.items.map((i) => ({
      slotNo: i.slotNo,
      productId: i.productId,
      price: i.price,
      name: i.name,
      category: i.category ?? "TCG",
      quantity: i.quantity ?? 1,
      stock: 0,
      enabled: true,
      finalPrice: i.finalPrice ?? i.price,
      campaignId: null,
    })),
    campaignIds: [],
    ...(t.unitsDelivered !== undefined ? { unitsDelivered: t.unitsDelivered } : {}),
    ...(t.deliveredAny !== undefined ? { deliveredAny: t.deliveredAny } : {}),
  };
}

const SETTLED = new Set(["DISPENSED", "COMPLETED", "REFUNDED", "FREE_VEND_DISPENSED"]);

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  if (text === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export async function startFakeVndy(token: string): Promise<FakeVndy> {
  const state = {
    machines: [] as FakeVndyMachine[],
    slots: new Map<string, FakeVndySlot[]>(),
    transactions: new Map<string, FakeVndyTransaction[]>(),
    diagnostics: new Map<string, Record<string, unknown>>(),
    calls: [] as FakeVndyCall[],
    failWith: null as number | null,
    writes: "ok" as "ok" | "missing",
    sellBeforeNextWrite: null as { machineId: string; slotNo: number } | null,
  };
  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const body = req.method === "GET" ? null : await readBody(req);
      state.calls.push({
        method: req.method ?? "GET",
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        body,
      });
      const send = (status: number, json: unknown) => {
        res.writeHead(status, {
          "content-type": "application/json; charset=utf-8",
          "ratelimit-limit": "120",
          "ratelimit-remaining": "119",
          "ratelimit-reset": "60",
        });
        res.end(JSON.stringify(json));
      };
      const express404 = () => {
        res.writeHead(404, { "content-type": "text/html; charset=utf-8" });
        res.end(`<pre>Cannot ${req.method} ${url.pathname}</pre>`);
      };
      if (req.headers.authorization !== `Bearer ${token}`) {
        send(401, { error: "Invalid or expired token" });
        return;
      }
      if (state.failWith !== null) {
        send(state.failWith, { error: "Something went wrong" });
        return;
      }
      const p = url.pathname.replace(/^\/api\/v1/, "");
      if (req.method === "GET" && p === "/me") {
        send(200, {
          client: { id: "C-0000000000000001", name: "Testkund AB" },
          token: { id: "t1", name: "test", scopes: SCOPES, expiresAt: null },
          machineIds: state.machines.map((m) => m.id),
        });
        return;
      }
      if (req.method === "GET" && p === "/machines") {
        send(200, {
          machines: state.machines.map((m) => ({
            id: m.id,
            location: m.location ?? "Testkund AB",
            status: m.status ?? "online",
            connected: m.connected ?? true,
            productCount: (state.slots.get(m.id) ?? []).length,
            lastSeen: m.lastSeen ?? Math.floor(Date.now() / 1000),
            isSimulated: m.isSimulated ?? false,
            temperature1: null,
            temperature2: null,
            crmUnitId: null,
            vmNumber: m.vmNumber ?? null,
            crmUnitConflict: null,
          })),
        });
        return;
      }
      const m = /^\/machines\/([^/]+)\/(slots|diagnostics|transactions)$/.exec(p);
      const w = /^\/machines\/([^/]+)\/slots\/(\d+)\/stock$/.exec(p);
      const machineId = decodeURIComponent((m ?? w)?.[1] ?? "");
      if ((m || w) && !state.machines.some((x) => x.id === machineId)) {
        if (w && req.method === "GET") return express404();
        send(404, { error: "Machine not found" });
        return;
      }
      if (m && req.method === "GET") {
        if (m[2] === "slots") {
          const slots = state.slots.get(machineId) ?? [];
          send(200, { machineId, slotCount: slots.length, slots: slots.map(slotJson) });
          return;
        }
        if (m[2] === "diagnostics") {
          const machine = state.machines.find((x) => x.id === machineId)!;
          send(200, {
            machineId,
            location: machine.location ?? "Testkund AB",
            status: machine.status ?? "online",
            connected: machine.connected ?? true,
            lastSeen: machine.lastSeen ?? Math.floor(Date.now() / 1000),
            onlineSince: Math.floor(Date.now() / 1000) - 3600,
            temperature1: null,
            temperature2: null,
            doorOpen: false,
            firmwareVersion: "TEST-DRIVES-LIFT-1.0",
            openIssues: [],
            versions: {},
            ...(state.diagnostics.get(machineId) ?? {}),
          });
          return;
        }
        // Köpen: nyast först, markören <createdAt>,<tradeNo>.
        const status = url.searchParams.get("status") ?? "settled";
        const sinceRaw = url.searchParams.get("since");
        if (sinceRaw !== null && !/^\d+$/.test(sinceRaw)) {
          send(400, { error: "since must be an integer (unix seconds)" });
          return;
        }
        const since = sinceRaw === null ? 0 : Number(sinceRaw);
        const limit = Math.min(200, Number(url.searchParams.get("limit")) || 50);
        const before = url.searchParams.get("before");
        let list = [...(state.transactions.get(machineId) ?? [])]
          .filter((t) =>
            status === "all"
              ? true
              : status === "settled"
                ? SETTLED.has(t.status)
                : !SETTLED.has(t.status),
          )
          .filter((t) => t.createdAt >= since)
          .sort((a, b) => b.createdAt - a.createdAt || (a.tradeNo < b.tradeNo ? 1 : -1));
        if (before) {
          const [at, no] = [Number(before.split(",")[0]), before.split(",").slice(1).join(",")];
          list = list.filter((t) => t.createdAt < at || (t.createdAt === at && t.tradeNo < no));
        }
        const page = list.slice(0, limit);
        const last = page.at(-1);
        send(200, {
          machineId,
          limit,
          nextBefore: list.length > limit && last ? `${last.createdAt},${last.tradeNo}` : null,
          transactions: page.map(txJson),
        });
        return;
      }
      if (w && req.method === "PUT" && state.writes === "ok") {
        const slotNo = Number(w[2]);
        const slot = (state.slots.get(machineId) ?? []).find((s) => s.slotNo === slotNo);
        if (!slot) {
          send(404, { error: "Slot not found" });
          return;
        }
        const b = (body ?? {}) as Record<string, unknown>;
        if (!Number.isInteger(b.quantity) || (b.quantity as number) < 0) {
          send(400, { error: "quantity must be a non-negative integer" });
          return;
        }
        if (
          state.sellBeforeNextWrite &&
          state.sellBeforeNextWrite.machineId === machineId &&
          state.sellBeforeNextWrite.slotNo === slotNo
        ) {
          state.sellBeforeNextWrite = null;
          slot.quantity = Math.max(0, (slot.quantity ?? 0) - 1);
          // Köpet syns också bland köpen (som hos Vndy).
          const at = Math.floor(Date.now() / 1000);
          const list = state.transactions.get(machineId) ?? [];
          list.push({
            tradeNo: `quote_${Date.now()}_racesale${list.length}`,
            status: "DISPENSED",
            createdAt: at,
            completedAt: at,
            totalAmount: slot.price ?? 0,
            items: [
              {
                slotNo,
                productId: slot.productId ?? "okand",
                name: slot.name ?? "Okänd",
                price: slot.price ?? 0,
              },
            ],
          });
          state.transactions.set(machineId, list);
        }
        if (b.expectedQuantity !== slot.quantity) {
          send(409, { error: "stale", current: slot.quantity });
          return;
        }
        slot.quantity = b.quantity as number;
        send(200, { machineId, slot: slotJson(slot) });
        return;
      }
      express404();
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/api/v1`,
    get machines() {
      return state.machines;
    },
    get slots() {
      return state.slots;
    },
    get transactions() {
      return state.transactions;
    },
    get diagnostics() {
      return state.diagnostics;
    },
    get calls() {
      return state.calls;
    },
    get failWith() {
      return state.failWith;
    },
    set failWith(v: number | null) {
      state.failWith = v;
    },
    get writes() {
      return state.writes;
    },
    set writes(v: "ok" | "missing") {
      state.writes = v;
    },
    get sellBeforeNextWrite() {
      return state.sellBeforeNextWrite;
    },
    set sellBeforeNextWrite(v: { machineId: string; slotNo: number } | null) {
      state.sellBeforeNextWrite = v;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
