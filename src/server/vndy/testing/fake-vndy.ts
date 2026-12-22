/**
 * Låtsas-Vndy (integrations-API v1) för tester: en HTTP-server på 127.0.0.1 med samma former
 * som Vndys riktiga svar (fångade 2026-12-06, docs/vndy-api.md):
 *
 *   GET /api/v1/me, /machines, /machines/:id/slots, /diagnostics, /transactions
 *   (status=settled|unsettled|all, since, before=<createdAt>,<tradeNo>, limit; nyast först).
 *   GET /api/v1/reports/sales?from&to&machineIds: dagarna (byDay) med levererat, skuld och
 *   tillbakadraget; utan `machineIds` gäller rapporten alla automater (som Vndy).
 *   PUT /api/v1/machines/:id/slots/:slotNo/stock med {quantity, expectedQuantity} och
 *   Idempotency-Key, som Vndys bekräftade kontrakt (docs/vndy-api.md):
 *     - utan giltig nyckel (8–128 av A–Z, a–z, 0–9, _ och -): 400 idempotency_key_required;
 *     - samma nyckel igen: samma svar, ingen ny skrivning;
 *     - antal som inte är ett heltal 0–999: 400 invalid_quantity;
 *     - expectedQuantity saknas: 400 (Binderlab skriver aldrig över utan jämförelse);
 *     - fel gammalt antal: 409 quantity_changed med currentQuantity;
 *     - högst 30 skrivningar per 60 s: 429 (ratelimit-*-huvuden på varje skrivning).
 *
 *   PUT /api/v1/machines/:id/slots/:slotNo/price med {price} (heltal öre 1–100000, eller null =
 *   varans pris) och Idempotency-Key: utan nyckel 400 idempotency_key_required, samma nyckel
 *   ger samma svar, annat pris 400 invalid_price.
 *   Planogrammets utkast: GET …/planogram/draft ({revision, slots: [det som ligger i utkastet]}),
 *   PATCH …/planogram/draft med {revision, slots: [{slotNo, productId, price}]} (fel revision:
 *   409 revision_conflict; "available": 400 "available cannot be staged here") och POST
 *   …/planogram/draft/apply (tillämpar allt i utkastet, tomt efteråt). Nyckel krävs på båda.
 *   `writes`, `dropNextWriteResponse`, `dropWriteResponses` och `beforeNextWrite` gäller också
 *   pris- och utkastskrivningarna.
 *
 * Fel token ger 401, en automat utanför token 404 JSON och en okänd adress Express-404 (HTML).
 * `writes: "missing"` låter skrivadressen saknas (som om Vndy inte har den),
 * `dropNextWriteResponse` skriver men svarar aldrig (som en timeout), `dropWriteResponses` gör
 * det för så många svar i rad (även upprepade nycklar) och `sellBeforeNextWrite`
 * gör ett köp i facket strax före skrivningen (ger 409). Testerna anropar aldrig riktiga Vndy.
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
  /** Varans pris (Vndys productPrice). */
  price?: number | null;
  /** Fackets eget pris (Vndys slotPrice); null/saknas = varans pris gäller. */
  slotPrice?: number | null;
  hidden?: boolean;
  available?: boolean;
}

/** Ett fack i planogrammets utkast. */
export interface FakeVndyStaged {
  slotNo: number;
  productId: string | null;
  price: number | null;
}

export interface FakeVndyPlanogram {
  revision: number;
  staged: FakeVndyStaged[];
}

export interface FakeVndyItem {
  slotNo: number;
  productId: string;
  name: string;
  category?: string;
  price: number;
  /** Radens pris (alla pack av varan) efter kampanj, som i Vndy. Standard: price × quantity. */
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

/** En dag i försäljningsrapporten (låtsas-Vndy räknar fram den ur köpen om den inte är satt). */
export interface FakeVndySalesDay {
  period: string;
  sales: number;
  deliveredOre: number;
  owedOre: number;
  voidedOre: number;
  units: number;
}

export interface FakeVndyCall {
  readonly method: string;
  readonly path: string;
  readonly query: Record<string, string>;
  readonly body: unknown;
  /** Idempotency-Key-huvudet, om det skickades. */
  readonly idempotencyKey: string | null;
}

export interface FakeVndy {
  /** Bas-adressen som klienten får (…/api/v1). */
  readonly baseUrl: string;
  readonly machines: FakeVndyMachine[];
  readonly slots: Map<string, FakeVndySlot[]>;
  readonly transactions: Map<string, FakeVndyTransaction[]>;
  readonly diagnostics: Map<string, Record<string, unknown>>;
  /**
   * Försäljningsrapportens dagar per automat. Saknas automaten räknas dagarna ur köpen:
   * levererat = DISPENSED/COMPLETED/FREE_VEND_DISPENSED, och för NEEDS_REFUND andelen
   * `unitsDelivered` av köpet (resten är skuld); CANCELLED/CHARGE_VOIDED är tillbakadraget.
   */
  readonly salesDays: Map<string, FakeVndySalesDay[]>;
  /** Svara med den här statusen på försäljningsrapporten (t.ex. 403 utan reports:read). */
  salesReportFailWith: number | null;
  readonly calls: FakeVndyCall[];
  /** Svara med den här statusen på allt (t.ex. 429 eller 500). */
  failWith: number | null;
  /** "ok" (standard) eller "missing" (skrivadressen finns inte, Express-404). */
  writes: "ok" | "missing";
  /**
   * Ett köp sker i facket strax före nästa skrivning till facket (ger 409); `times` (standard 1)
   * gör det så många skrivningar i rad.
   */
  sellBeforeNextWrite: { machineId: string; slotNo: number; times?: number } | null;
  /** Nästa skrivning sparas men får aldrig något svar (anslutningen bryts, som en timeout). */
  dropNextWriteResponse: boolean;
  /**
   * Så många skrivsvar i rad (även svar på en upprepad nyckel) når aldrig fram; skrivningen
   * sparas ändå. Som en timeout både på första försöket och på det nya försöket.
   */
  dropWriteResponses: number;
  /**
   * Körs (en gång) strax innan nästa skrivning behandlas, t.ex. för att spara en ändring i
   * appen mitt i en sändning. För utkastet (PATCH och apply) är facket 0.
   */
  beforeNextWrite: ((machineId: string, slotNo: number) => Promise<void> | void) | null;
  /** Skrivningar som faktiskt ändrade ett fack (inte upprepade nycklar eller nekade). */
  readonly appliedWrites: number;
  /** Skrivgränsen (Vndy: 30 per 60 s). */
  writeLimit: number;
  /** Planogrammets utkast per automat (skapas tomt vid första anropet). */
  readonly planograms: Map<string, FakeVndyPlanogram>;
  /** Prisskrivningar som faktiskt ändrade ett fack (inte upprepade nycklar eller nekade). */
  readonly appliedPriceWrites: number;
  /** Tillämpade utkast. */
  readonly appliedDrafts: number;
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

/** Priset som gäller i facket: fackets eget, annars varans. */
function effectivePrice(s: FakeVndySlot): number | null {
  return s.slotPrice ?? s.price ?? null;
}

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
    price: effectivePrice(s),
    slotPrice: s.slotPrice ?? null,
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
      finalPrice: i.finalPrice ?? i.price * (i.quantity ?? 1),
      campaignId: null,
    })),
    campaignIds: [],
    ...(t.unitsDelivered !== undefined ? { unitsDelivered: t.unitsDelivered } : {}),
    ...(t.deliveredAny !== undefined ? { deliveredAny: t.deliveredAny } : {}),
  };
}

/** Dagen i Europe/Stockholm för en tid i sekunder. */
function stockholmDay(seconds: number): string {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Stockholm",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(seconds * 1000));
}

/** Försäljningsrapportens dagar ur köpen (se `salesDays`). */
function salesDaysFrom(list: readonly FakeVndyTransaction[]): FakeVndySalesDay[] {
  const days = new Map<string, FakeVndySalesDay>();
  for (const t of list) {
    const period = stockholmDay(t.createdAt);
    const d = days.get(period) ?? {
      period,
      sales: 0,
      deliveredOre: 0,
      owedOre: 0,
      voidedOre: 0,
      units: 0,
    };
    const units = t.items.reduce((n, i) => n + (i.quantity ?? 1), 0);
    const status = t.status.toUpperCase();
    if (status === "DISPENSED" || status === "COMPLETED" || status === "FREE_VEND_DISPENSED") {
      d.sales += 1;
      d.deliveredOre += t.totalAmount;
      d.units += units;
    } else if (status === "NEEDS_REFUND") {
      const delivered =
        units > 0 && t.unitsDelivered !== undefined
          ? Math.round((t.totalAmount * Math.min(units, t.unitsDelivered)) / units)
          : 0;
      d.sales += 1;
      d.deliveredOre += delivered;
      d.owedOre += t.totalAmount - delivered;
      d.units += t.unitsDelivered ?? 0;
    } else if (status === "CANCELLED" || status === "CHARGE_VOIDED") {
      d.voidedOre += t.totalAmount;
    }
    days.set(period, d);
  }
  return [...days.values()];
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
    salesDays: new Map<string, FakeVndySalesDay[]>(),
    salesReportFailWith: null as number | null,
    calls: [] as FakeVndyCall[],
    failWith: null as number | null,
    writes: "ok" as "ok" | "missing",
    sellBeforeNextWrite: null as { machineId: string; slotNo: number; times?: number } | null,
    dropNextWriteResponse: false,
    dropWriteResponses: 0,
    beforeNextWrite: null as ((machineId: string, slotNo: number) => Promise<void> | void) | null,
    appliedWrites: 0,
    writeLimit: 30,
    writeTimes: [] as number[],
    replays: new Map<string, { status: number; body: unknown }>(),
    planograms: new Map<string, FakeVndyPlanogram>(),
    appliedPriceWrites: 0,
    appliedDrafts: 0,
  };
  const planogram = (machineId: string): FakeVndyPlanogram => {
    let p = state.planograms.get(machineId);
    if (!p) {
      p = { revision: 1, staged: [] };
      state.planograms.set(machineId, p);
    }
    return p;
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
        idempotencyKey:
          typeof req.headers["idempotency-key"] === "string"
            ? req.headers["idempotency-key"]
            : null,
      });
      const isWrite = req.method === "PUT" || req.method === "PATCH" || req.method === "POST";
      const send = (status: number, json: unknown) => {
        const writesNow = state.writeTimes.length;
        res.writeHead(status, {
          "content-type": "application/json; charset=utf-8",
          ...(isWrite
            ? {
                "ratelimit-limit": String(state.writeLimit),
                "ratelimit-policy": `${state.writeLimit};w=60`,
                "ratelimit-remaining": String(Math.max(0, state.writeLimit - writesNow)),
                "ratelimit-reset": "60",
              }
            : { "ratelimit-limit": "120", "ratelimit-remaining": "119", "ratelimit-reset": "60" }),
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
      if (req.method === "GET" && p === "/reports/sales") {
        if (state.salesReportFailWith !== null) {
          send(state.salesReportFailWith, { error: "Missing scope reports:read" });
          return;
        }
        const from = url.searchParams.get("from") ?? "";
        const to = url.searchParams.get("to") ?? "";
        if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
          send(400, { error: "from and to must be dates" });
          return;
        }
        // Som Vndy: bara `machineIds` filtrerar; utan det gäller rapporten alla automater.
        const wanted = (url.searchParams.get("machineIds") ?? "").split(",").filter(Boolean);
        const machines = state.machines.filter((x) => wanted.length === 0 || wanted.includes(x.id));
        const byDay = new Map<string, FakeVndySalesDay>();
        for (const x of machines) {
          const days =
            state.salesDays.get(x.id) ?? salesDaysFrom(state.transactions.get(x.id) ?? []);
          for (const d of days) {
            if (d.period < from || d.period > to) continue;
            const acc = byDay.get(d.period) ?? {
              period: d.period,
              sales: 0,
              deliveredOre: 0,
              owedOre: 0,
              voidedOre: 0,
              units: 0,
            };
            acc.sales += d.sales;
            acc.deliveredOre += d.deliveredOre;
            acc.owedOre += d.owedOre;
            acc.voidedOre += d.voidedOre;
            acc.units += d.units;
            byDay.set(d.period, acc);
          }
        }
        // Varje dag i perioden står med, också dagar utan försäljning.
        const list: (FakeVndySalesDay & { periodStart: string })[] = [];
        for (let d = new Date(`${from}T12:00:00Z`); ; d.setUTCDate(d.getUTCDate() + 1)) {
          const period = d.toISOString().slice(0, 10);
          if (period > to) break;
          const x = byDay.get(period) ?? {
            period,
            sales: 0,
            deliveredOre: 0,
            owedOre: 0,
            voidedOre: 0,
            units: 0,
          };
          list.push({ ...x, periodStart: `${period}T00:00:00+01:00` });
        }
        const totals = list.reduce(
          (t, x) => ({
            sales: t.sales + x.sales,
            deliveredOre: t.deliveredOre + x.deliveredOre,
            owedOre: t.owedOre + x.owedOre,
            voidedOre: t.voidedOre + x.voidedOre,
            units: t.units + x.units,
          }),
          { sales: 0, deliveredOre: 0, owedOre: 0, voidedOre: 0, units: 0 },
        );
        send(200, {
          frame: {
            from: `${from}T00:00:00+01:00`,
            to: `${to}T23:59:59+01:00`,
            timezone: "Europe/Stockholm",
            machines: machines.map((x) => ({ id: x.id, location: x.location ?? "Testkund AB" })),
          },
          includesAmounts: true,
          totals,
          byDay: list,
        });
        return;
      }
      const m = /^\/machines\/([^/]+)\/(slots|diagnostics|transactions)$/.exec(p);
      const w = /^\/machines\/([^/]+)\/slots\/(\d+)\/stock$/.exec(p);
      const pw = /^\/machines\/([^/]+)\/slots\/(\d+)\/price$/.exec(p);
      const pd = /^\/machines\/([^/]+)\/planogram\/draft(\/apply)?$/.exec(p);
      const machineId = decodeURIComponent((m ?? w ?? pw ?? pd)?.[1] ?? "");
      if ((m || w || pw || pd) && !state.machines.some((x) => x.id === machineId)) {
        if ((w || pw) && req.method === "GET") return express404();
        send(404, { error: "Machine not found" });
        return;
      }
      /**
       * Gemensamt för alla skrivningar: skrivgränsen (30 per 60 s, alla skrivanrop räknas), en
       * giltig nyckel och samma svar för samma nyckel. Ger nyckeln för svaret, eller null när
       * svaret redan skickats.
       */
      const writeGate = (): string | null => {
        const t = Date.now();
        state.writeTimes = state.writeTimes.filter((at) => at > t - 60_000);
        if (state.writeTimes.length >= state.writeLimit) {
          send(429, { error: "rate_limited", message: "Too many write requests." });
          return null;
        }
        state.writeTimes.push(t);
        const key = req.headers["idempotency-key"];
        if (typeof key !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(key)) {
          send(400, {
            error: "idempotency_key_required",
            message:
              "Send an Idempotency-Key header: 8 to 128 characters of A-Z, a-z, 0-9, _ or -.",
          });
          return null;
        }
        const replayKey = `${machineId}:${key}`;
        const replay = state.replays.get(replayKey);
        if (replay) {
          if (dropAnswer()) return null;
          send(replay.status, replay.body);
          return null;
        }
        return replayKey;
      };
      /** Svaret når inte fram (dropWriteResponses): anslutningen bryts. */
      const dropAnswer = (): boolean => {
        if (state.dropWriteResponses <= 0) return false;
        state.dropWriteResponses -= 1;
        res.destroy();
        return true;
      };
      /** Ett lyckat svar på en pris- eller utkastskrivning: sparas för nyckeln, kan tappas. */
      const answerWrite = (replayKey: string, answer: unknown) => {
        state.replays.set(replayKey, { status: 200, body: answer });
        if (state.dropNextWriteResponse) {
          state.dropNextWriteResponse = false;
          res.destroy();
          return;
        }
        if (dropAnswer()) return;
        send(200, answer);
      };
      const runHook = async (slotNo: number) => {
        const hook = state.beforeNextWrite;
        if (hook) {
          state.beforeNextWrite = null;
          await hook(machineId, slotNo);
        }
      };
      if ((pw || (pd && req.method !== "GET")) && state.writes === "missing") {
        express404();
        return;
      }
      if (pw && req.method === "PUT") {
        const replayKey = writeGate();
        if (replayKey === null) return;
        const slotNo = Number(pw[2]);
        const slot = (state.slots.get(machineId) ?? []).find((s) => s.slotNo === slotNo);
        if (!slot) {
          send(404, { error: "Slot not found" });
          return;
        }
        const b = (body ?? {}) as Record<string, unknown>;
        const price = b.price;
        if (
          !("price" in b) ||
          (price !== null &&
            (!Number.isInteger(price) || (price as number) < 1 || (price as number) > 100_000))
        ) {
          send(400, {
            error: "invalid_price",
            message:
              "price must be an integer from 1 to 100000 öre, or null to use the product's price.",
          });
          return;
        }
        await runHook(slotNo);
        const previousPrice = effectivePrice(slot);
        slot.slotPrice = price as number | null;
        state.appliedPriceWrites += 1;
        const answer = {
          machineId,
          slotNo,
          price: effectivePrice(slot),
          slotPrice: slot.slotPrice ?? null,
          productPrice: slot.price ?? null,
          previousPrice,
          state: "stored",
        };
        answerWrite(replayKey, answer);
        return;
      }
      if (pd && !pd[2] && req.method === "GET") {
        const d = planogram(machineId);
        send(200, { machineId, revision: d.revision, slots: d.staged });
        return;
      }
      if (pd && !pd[2] && req.method === "PATCH") {
        const replayKey = writeGate();
        if (replayKey === null) return;
        await runHook(0);
        const d = planogram(machineId);
        const b = (body ?? {}) as Record<string, unknown>;
        if (b.revision !== d.revision) {
          send(409, {
            error: "revision_conflict",
            message: "The draft has changed; read it again.",
            revision: d.revision,
          });
          return;
        }
        const list = Array.isArray(b.slots) ? (b.slots as Record<string, unknown>[]) : null;
        if (!list || list.length === 0) {
          send(400, { error: "invalid_request", message: "slots must be a non-empty array." });
          return;
        }
        if (list.some((x) => typeof x === "object" && x !== null && "available" in x)) {
          send(400, { error: "invalid_request", message: "available cannot be staged here" });
          return;
        }
        const slots = state.slots.get(machineId) ?? [];
        for (const x of list) {
          if (!slots.some((s) => s.slotNo === x.slotNo)) {
            send(404, { error: "Slot not found" });
            return;
          }
          if (!Number.isInteger(x.price) || (x.price as number) < 1) {
            send(400, { error: "invalid_price", message: "price must be a positive integer." });
            return;
          }
        }
        for (const x of list) {
          d.staged = d.staged.filter((st) => st.slotNo !== x.slotNo);
          d.staged.push({
            slotNo: x.slotNo as number,
            productId: typeof x.productId === "string" ? x.productId : null,
            price: x.price as number,
          });
        }
        d.revision += 1;
        const answer = { machineId, revision: d.revision, slots: d.staged };
        answerWrite(replayKey, answer);
        return;
      }
      if (pd && pd[2] && req.method === "POST") {
        const replayKey = writeGate();
        if (replayKey === null) return;
        await runHook(0);
        const d = planogram(machineId);
        const slots = state.slots.get(machineId) ?? [];
        for (const st of d.staged) {
          const slot = slots.find((s) => s.slotNo === st.slotNo);
          if (!slot) continue;
          if (st.productId !== null && st.productId !== slot.productId)
            slot.productId = st.productId;
          if (st.price !== null) slot.slotPrice = st.price;
        }
        const applied = d.staged.length;
        d.staged = [];
        d.revision += 1;
        state.appliedDrafts += 1;
        const answer = { machineId, applied, revision: d.revision, state: "applied" };
        answerWrite(replayKey, answer);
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
        const replayKey = writeGate();
        if (replayKey === null) return;
        const slotNo = Number(w[2]);
        const slot = (state.slots.get(machineId) ?? []).find((s) => s.slotNo === slotNo);
        if (!slot) {
          send(404, { error: "Slot not found" });
          return;
        }
        const b = (body ?? {}) as Record<string, unknown>;
        if (
          !Number.isInteger(b.quantity) ||
          (b.quantity as number) < 0 ||
          (b.quantity as number) > 999
        ) {
          send(400, {
            error: "invalid_quantity",
            message: "quantity must be a whole number of units from 0 to 999.",
          });
          return;
        }
        if (!Number.isInteger(b.expectedQuantity)) {
          // Riktiga Vndy skriver över utan jämförelse med behörigheten lanes:overwrite;
          // Binderlab gör aldrig det, så låtsas-Vndy nekar.
          send(400, { error: "expected_quantity_required", message: "Send expectedQuantity." });
          return;
        }
        const hook = state.beforeNextWrite;
        if (hook) {
          state.beforeNextWrite = null;
          await hook(machineId, slotNo);
        }
        const sale = state.sellBeforeNextWrite;
        if (sale && sale.machineId === machineId && sale.slotNo === slotNo) {
          const left = (sale.times ?? 1) - 1;
          state.sellBeforeNextWrite = left > 0 ? { ...sale, times: left } : null;
          slot.quantity = Math.max(0, (slot.quantity ?? 0) - 1);
          // Köpet syns också bland köpen (som hos Vndy).
          const at = Math.floor(Date.now() / 1000);
          const list = state.transactions.get(machineId) ?? [];
          list.push({
            tradeNo: `quote_${Date.now()}_racesale${list.length}`,
            status: "DISPENSED",
            createdAt: at,
            completedAt: at,
            totalAmount: effectivePrice(slot) ?? 0,
            items: [
              {
                slotNo,
                productId: slot.productId ?? "okand",
                name: slot.name ?? "Okänd",
                price: effectivePrice(slot) ?? 0,
              },
            ],
          });
          state.transactions.set(machineId, list);
        }
        if (b.expectedQuantity !== slot.quantity) {
          send(409, {
            error: "quantity_changed",
            message: "The slot's count is not the one this request expected; nothing was changed.",
            currentQuantity: slot.quantity,
          });
          return;
        }
        const previousQuantity = slot.quantity;
        slot.quantity = b.quantity as number;
        state.appliedWrites += 1;
        const answer = {
          machineId,
          slotNo,
          quantity: slot.quantity,
          previousQuantity,
          state: "stored",
          catalogRefresh: "queued",
          catalogCommandId: 4700 + state.appliedWrites,
        };
        state.replays.set(replayKey, { status: 200, body: answer });
        if (state.dropNextWriteResponse) {
          // Sparat, men svaret når aldrig fram (som en timeout).
          state.dropNextWriteResponse = false;
          res.destroy();
          return;
        }
        send(200, answer);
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
    get salesDays() {
      return state.salesDays;
    },
    get salesReportFailWith() {
      return state.salesReportFailWith;
    },
    set salesReportFailWith(v: number | null) {
      state.salesReportFailWith = v;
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
    set sellBeforeNextWrite(v: { machineId: string; slotNo: number; times?: number } | null) {
      state.sellBeforeNextWrite = v;
    },
    get dropNextWriteResponse() {
      return state.dropNextWriteResponse;
    },
    set dropNextWriteResponse(v: boolean) {
      state.dropNextWriteResponse = v;
    },
    get dropWriteResponses() {
      return state.dropWriteResponses;
    },
    set dropWriteResponses(v: number) {
      state.dropWriteResponses = v;
    },
    get beforeNextWrite() {
      return state.beforeNextWrite;
    },
    set beforeNextWrite(v: ((machineId: string, slotNo: number) => Promise<void> | void) | null) {
      state.beforeNextWrite = v;
    },
    get appliedWrites() {
      return state.appliedWrites;
    },
    get writeLimit() {
      return state.writeLimit;
    },
    set writeLimit(v: number) {
      state.writeLimit = v;
    },
    get planograms() {
      return state.planograms;
    },
    get appliedPriceWrites() {
      return state.appliedPriceWrites;
    },
    get appliedDrafts() {
      return state.appliedDrafts;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
