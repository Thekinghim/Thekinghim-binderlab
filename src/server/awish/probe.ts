/**
 * Felsökning (TILLFÄLLIGT, tas bort efter 2026-12-06): Awish slutade skapa order för våra
 * automater 2026-12-04 13:50 UTC, fast automaterna säljer. Provet letar efter data hos Awish
 * som är nyare än så, i alla källor som går att läsa, och sparar svaren kort i
 * data_sources.cursor -> lastRun -> probe.
 *
 * - Bara läsningar. gRPC: bara AWISH_PROBE_METHODS (aldrig Merchant, aldrig en skrivning).
 *   Webbpanelen: bara AWISH_PROBE_DOCUMENTS (frågor) och högst en inloggning (Signin) per
 *   körning, med reservvägens inloggning (samma token till alla frågor).
 * - Kastar aldrig: varje del har egen try/catch, och hela provet har en tidsgräns.
 * - Svaren rensas: nycklar som kan bära hemligheter eller personuppgifter tas bort, långa
 *   kodade värden och e-postadresser döljs, och varje svar kortas.
 */

import type { AwishApi, AwishCallOptions } from "./grpc-client";
import { AwishApiError } from "./grpc-client";
import { safeErrorText } from "./health";
import type { AwishProbeOperation, AwishWebApi } from "./web-client";

export interface ProbeEntry {
  q: string;
  r: string;
}

/** Provet körs bara före den här tiden. */
export const PROBE_ACTIVE_UNTIL = Date.parse("2026-12-06T00:00:00Z");
/** Sista ordern från Awish kom strax före den här tiden. */
export const PROBE_CUTOFF_MS = Date.parse("2026-12-04T13:50:00Z");
/** Hela provets tid (ms). */
export const PROBE_BUDGET_MS = 12_000;
/** Webbpanelens del körs högst så här ofta (den loggar in). */
export const PROBE_WEB_INTERVAL_MS = 30 * 60_000;
/** Våra automater hos Awish. */
export const PROBE_MACHINE_IDS = [10219, 10234, 10235, 10236] as const;
/** Längsta svaret per post (gRPC och sammanfattningar). */
export const PROBE_MAX_CHARS = 400;
/** Längsta svaret för exempel på maskinloggar (två exempel à 300 tecken). */
export const PROBE_SAMPLE_MAX_CHARS = 700;

export function probeActive(now: Date): boolean {
  return now.getTime() < PROBE_ACTIVE_UNTIL;
}

/** Är det dags för webbpanelens del (högst var 30:e minut)? */
export function webProbeDue(now: Date, lastAt: string | null | undefined): boolean {
  if (!probeActive(now)) return false;
  if (!lastAt) return true;
  const last = Date.parse(lastAt);
  return !Number.isFinite(last) || now.getTime() - last >= PROBE_WEB_INTERVAL_MS;
}

// ---------------------------------------------------------------------------
// Rensning och sammanfattning (rena funktioner)
// ---------------------------------------------------------------------------

/** Nycklar som tas bort ur svaren (hemligheter, inloggning, personuppgifter, adresser). */
export const PROBE_REDACT_KEYS =
  /secret|password|passwd|pwd|app_key|appkey|appid|api_?key|access_?key|private|^key$|_key$|^sign$|signature|token|auth|credential|cookie|session|wifi|ssid|imei|iccid|whitelist|tel|email|contact|address|phone|ip$/i;

/**
 * Värdet efter ett hemligt namn i en text (`password=x`, `"wifi_password":"x"`, även i
 * JSON som ligger som text i ett annat JSON-värde: `\"token\":\"x\"`).
 */
const SECRET_VALUE_IN_TEXT =
  /([A-Za-z_]*(?:secret|password|passwd|pwd|app_?key|appid|api_?key|access_?key|token|imei|iccid|email|phone)[A-Za-z_]*)[\\"']*\s*[:=]\s*[\\"']*[^\s"',}\\]+/gi;

/** Döljer värden efter hemliga namn, långa kodade värden och e-postadresser i en text. */
export function maskText(text: string): string {
  return text
    .replace(SECRET_VALUE_IN_TEXT, "$1 [dolt]")
    .replace(/[^\s"'<>@,;:]+@[^\s"'<>@,;:]+/g, "[e-post]")
    .replace(/[A-Za-z0-9+/=_-]{32,}/g, "[dolt]");
}

/** Rensar ett svar rekursivt: farliga nycklar bort, texter maskade, djupet begränsat. */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[djupt]";
  if (typeof value === "string") return maskText(value);
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (PROBE_REDACT_KEYS.test(k)) continue;
      out[k] = redact(v, depth + 1);
    }
    return out;
  }
  return value;
}

/** JSON av ett rensat värde, kortat. */
export function clipJson(value: unknown, max = PROBE_MAX_CHARS): string {
  let text: string;
  try {
    text = JSON.stringify(redact(value)) ?? String(value);
  } catch {
    text = String(value);
  }
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** En maskinlogg: payload som JSON rensas som ett svar, annars som text. Kortad. */
export function redactPayload(payload: unknown, max = 300): string {
  let value: unknown = payload;
  if (typeof payload === "string") {
    const t = payload.trim();
    if (t.startsWith("{") || t.startsWith("[")) {
      try {
        value = JSON.parse(t);
      } catch {
        value = payload;
      }
    }
  }
  const text = typeof value === "string" ? maskText(value) : clipJson(value, max + 1);
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

const TS_FIELDS = ["created_at", "updated_at", "pushed_at", "pay_time", "arrived_at"] as const;

/**
 * En tidpunkt ur Awish: `abs` = ms när tiden har tidszon (Z, +08:00) eller är ett tal (Unix
 * s/ms); `naive` = ms om texten utan tidszon läses som UTC. Okänt: null.
 */
export function parseAwishTime(v: unknown): { abs: number | null; naive: number | null } | null {
  if (typeof v === "number" || (typeof v === "string" && /^\d{9,13}$/.test(v.trim()))) {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return null;
    return { abs: n > 1e12 ? n : n * 1000, naive: null };
  }
  if (typeof v !== "string") return null;
  const t = v.trim();
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(.*)$/.exec(t);
  if (!m) return null;
  const rest = (m[3] ?? "").trim();
  if (rest === "") {
    const ms = Date.parse(`${m[1]}T${m[2]}Z`);
    return Number.isFinite(ms) ? { abs: null, naive: ms } : null;
  }
  const ms = Date.parse(`${m[1]}T${m[2]}${rest}`);
  return Number.isFinite(ms) ? { abs: ms, naive: null } : null;
}

export interface TimeStats {
  /** Den senaste tiden som Awish skrev den. */
  max: string | null;
  /**
   * Rader nyare än 13:50 UTC, med tre tolkningar av tider utan tidszon: som UTC, som svensk
   * vintertid (UTC+1) och som Kina-tid (UTC+8). Tider med tidszon räknas lika i alla tre.
   */
  newer: [utc: number, se: number, cn: number];
}

/** Senaste tid och antal rader efter 13:50 UTC (en rad räknas efter sin senaste tid). */
export function timeStats(rows: readonly unknown[], cutoffMs = PROBE_CUTOFF_MS): TimeStats {
  let max: string | null = null;
  let maxKey = Number.NEGATIVE_INFINITY;
  const newer: [number, number, number] = [0, 0, 0];
  const offsets = [0, 3_600_000, 8 * 3_600_000];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const r = row as Record<string, unknown>;
    const best = [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY];
    for (const f of TS_FIELDS) {
      const t = parseAwishTime(r[f]);
      if (!t) continue;
      const key = t.abs ?? t.naive ?? Number.NEGATIVE_INFINITY;
      if (key > maxKey) {
        maxKey = key;
        max = String(r[f]);
      }
      offsets.forEach((off, i) => {
        const ms = t.abs ?? (t.naive === null ? Number.NEGATIVE_INFINITY : t.naive - off);
        if (ms > (best[i] ?? Number.NEGATIVE_INFINITY)) best[i] = ms;
      });
    }
    best.forEach((ms, i) => {
      if (ms > cutoffMs) newer[i] = (newer[i] ?? 0) + 1;
    });
  }
  return { max, newer };
}

function pick(row: unknown, keys: readonly string[]): Record<string, unknown> {
  const r = (row && typeof row === "object" ? row : {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of keys) if (r[k] !== undefined && r[k] !== null && r[k] !== "") out[k] = r[k];
  return out;
}

/** Rader: totalt, antal, senaste tid, antal efter 13:50, första id:na och några rader. */
export function summarizeRows(
  rows: readonly unknown[],
  keys: readonly string[],
  extra: Record<string, unknown> = {},
  sampleRows = 3,
): string {
  const ts = timeStats(rows);
  return clipJson({
    ...extra,
    n: rows.length,
    max: ts.max,
    nya: ts.newer,
    ids: rows.slice(0, 5).map((r) => (r as Record<string, unknown> | null)?.id ?? null),
    rader: rows.slice(0, sampleRows).map((r) => pick(r, keys)),
  });
}

/** Maskinloggar: metoder efter 13:50 (UTC, eller Kina-tid om tiderna saknar zon) med antal. */
export function summarizeMachineLogs(
  rows: readonly unknown[],
  total: unknown,
  cutoffMs = PROBE_CUTOFF_MS,
): { summary: string; samples: Array<{ method: string; r: string }> } {
  const after: Record<string, number> = {};
  const all: Record<string, number> = {};
  const byMethod = new Map<string, unknown[]>();
  for (const row of rows) {
    const r = (row ?? {}) as Record<string, unknown>;
    const method = String(r.method ?? "?");
    all[method] = (all[method] ?? 0) + 1;
    const t = parseAwishTime(r.pushed_at);
    // Utan zon: räknas som efter om den är efter gränsen även som UTC+8 (den strängaste).
    const ms = t ? (t.abs ?? (t.naive === null ? null : t.naive - 8 * 3_600_000)) : null;
    const isAfter = ms !== null && ms > cutoffMs;
    if (isAfter) after[method] = (after[method] ?? 0) + 1;
    const list = byMethod.get(method) ?? [];
    // Exempel: helst rader efter gränsen, annars de första.
    if (isAfter) list.unshift(row);
    else list.push(row);
    byMethod.set(method, list);
  }
  const ts = timeStats(rows, cutoffMs);
  const summary = clipJson({
    total,
    n: rows.length,
    max: ts.max,
    nya: ts.newer,
    efter: after,
    alla: all,
  });
  const samples = [...byMethod.entries()].slice(0, 6).map(([method, list]) => ({
    method,
    r: clip(
      list
        .slice(0, 2)
        .map((row) => {
          const r = (row ?? {}) as Record<string, unknown>;
          return `${String(r.id ?? "")}@${String(r.pushed_at ?? "")} ${redactPayload(r.payload)}`;
        })
        .join(" || "),
      PROBE_SAMPLE_MAX_CHARS,
    ),
  }));
  return { summary, samples };
}

/** Leveransloggar: totalt, senaste created_at, antal efter 13:50 och några rader. */
export function summarizeDeliveryLogs(rows: readonly unknown[], total: unknown): string {
  const created = rows.map((r) => pick(r, ["created_at"]));
  const ts = timeStats(created);
  return clipJson({
    total,
    n: rows.length,
    max: ts.max,
    nya: ts.newer,
    rader: rows
      .slice(0, 4)
      .map((r) => pick(r, ["status", "code", "delivery_index", "trace_id", "created_at"])),
  });
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Ett fel som provet kan spara: art, svensk text och Awishs egen text (rensad). */
export function probeError(error: unknown): string {
  if (error instanceof AwishApiError) {
    const tech = error.technical ? ` [${error.technical}]` : "";
    return safeErrorText(
      `fel ${error.kind}${error.grpcCode === null ? "" : `/${error.grpcCode}`}: ${error.message}${tech}`,
      PROBE_MAX_CHARS,
    );
  }
  const msg = error instanceof Error ? error.message : String(error);
  return safeErrorText(`fel: ${msg}`, PROBE_MAX_CHARS);
}

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
}

function list(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

// ---------------------------------------------------------------------------
// Körningen
// ---------------------------------------------------------------------------

type ProbeTask = () => Promise<ProbeEntry[]>;

/** Kör uppgifterna högst `concurrency` åt gången, i ordning, tills tiden är slut. */
async function runTasks(
  tasks: readonly ProbeTask[],
  concurrency: number,
  left: () => number,
): Promise<ProbeEntry[][]> {
  const out: ProbeEntry[][] = tasks.map(() => []);
  let next = 0;
  let skipped = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= tasks.length) return;
      if (left() < 500) {
        skipped += 1;
        continue;
      }
      try {
        out[i] = await withTimeout(tasks[i]!(), Math.max(0, left()));
      } catch (error) {
        out[i] = [{ q: `uppgift ${i}`, r: probeError(error) }];
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, () => worker()));
  if (skipped > 0) out.push([{ q: "hoppades över", r: `${skipped} (tiden tog slut)` }]);
  return out;
}

/** Väntar högst `ms` på löftet (det fortsätter men lämnas; ett sent fel sväljs). */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  p.catch(() => undefined);
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new AwishApiError("timeout", "Provets tid tog slut.")),
      ms,
    );
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** Ett prov: frågan och svaret, eller felet. Kastar aldrig. */
async function item(q: string, run: () => Promise<string>): Promise<ProbeEntry[]> {
  try {
    return [{ q, r: await run() }];
  } catch (error) {
    return [{ q, r: probeError(error) }];
  }
}

export interface GrpcProbeInput {
  api: Pick<AwishApi, "probeRaw">;
  /** Högsta kända order-id (de tre nyaste läses, och glesa id efter dem). */
  topOrderId: number | null;
  /** Ms kvar av provet. */
  left: () => number;
}

/** gRPC-delen (B1 punkt 1-7). */
export async function grpcProbe(input: GrpcProbeInput): Promise<ProbeEntry[]> {
  const probeRaw = input.api.probeRaw;
  if (!probeRaw) return [{ q: "grpc", r: "probeRaw saknas" }];
  const per = (): AwishCallOptions => ({
    timeoutMs: 3_000,
    attempts: 1,
    retryServer: false,
    retryTimeout: false,
    stepLeftMs: input.left,
  });
  const raw = (method: Parameters<typeof probeRaw>[0], req: Record<string, unknown>) =>
    probeRaw.call(input.api, method, req, per());
  const tasks: ProbeTask[] = [];

  // 1. Automaterna: hjärtslag (drifttid i dag, signal, temperatur, version).
  for (const id of PROBE_MACHINE_IDS) {
    tasks.push(() =>
      item(`Machine ${id}`, async () => {
        const d = obj(obj(await raw("Machine", { id })).data);
        const c = obj(d.config);
        return clipJson({
          ...pick(d, ["id", "is_online", "status", "updated_at", "created_at"]),
          cfg: pick(c, [
            "uptime_minutes_today",
            "network_rssi",
            "temperature",
            "humidity",
            "app_version",
            "network_type",
            "updated_at",
          ]),
        });
      }),
    );
  }
  // 7. Serverns version.
  tasks.push(() => item("Version", async () => clipJson(await raw("Version", {}))));

  const top = input.topOrderId;
  // 2. De tre nyaste orderna med leveransloggar.
  if (top !== null) {
    for (const id of [top, top - 1, top - 2]) {
      tasks.push(() =>
        item(`Order ${id}`, async () => {
          const d = obj(obj(await raw("Order", { id })).data);
          if (!d.id) return "ingen";
          return clipJson({
            ...pick(d, ["id", "status", "machine_id", "pay_time", "date"]),
            rec: list(d.order_records).map((rec) => {
              const r = obj(rec);
              return {
                id: r.id,
                q: r.quantity,
                dl: list(r.delivery_logs).map((x) =>
                  pick(x, ["status", "fail_reason", "event_id", "created_at", "updated_at"]),
                ),
              };
            }),
          });
        }),
      );
    }
  }

  // 3. Orders med filter.
  const orders = (label: string, req: Record<string, unknown>) =>
    tasks.push(() =>
      item(`Orders ${label}`, async () => {
        const res = obj(await raw("Orders", req));
        return summarizeRows(
          list(res.data),
          ["id", "status", "machine_id", "pay_time"],
          pick(res, ["total", "last_page", "has_more", "next_cursor"]),
          2,
        );
      }),
    );
  orders("maskiner", { current_page: 1, per_page: 3, machine_ids: [...PROBE_MACHINE_IDS] });
  orders("limit 5", { limit: 5 });
  orders("cursor tom, limit 5", { cursor: "", limit: 5 });

  // 4. Glesa id efter den nyaste: finns order som inte står i listan?
  if (top !== null) {
    for (const step of [50, 100, 200, 500, 1000, 2000, 5000]) {
      const id = top + step;
      tasks.push(() =>
        item(`Order +${step} (${id})`, async () => {
          const d = obj(obj(await raw("Order", { id })).data);
          if (!d.id) return "ingen";
          return clipJson(pick(d, ["id", "status", "machine_id", "pay_time", "date"]));
        }),
      );
    }
  }

  // 5. Kampanjbilderna: visningar och klick (stiger de är skärmappen uppkopplad).
  for (const id of PROBE_MACHINE_IDS) {
    tasks.push(() =>
      item(`Banners ${id}`, async () => {
        const rows = list(obj(await raw("Banners", { machine_id: id })).data);
        return clipJson(rows.map((b) => pick(b, ["id", "views_count", "hit_count", "updated_at"])));
      }),
    );
  }
  // 6. Facken rått: status, felstatus, lås och antal per kanal.
  for (const id of PROBE_MACHINE_IDS) {
    tasks.push(() =>
      item(`Products ${id}`, async () => {
        const rows = list(obj(await raw("Products", { machine_id: id })).data);
        return clip(
          rows
            .map((p) => {
              const r = obj(p);
              const ch = obj(r.channel);
              return `${String(ch.name ?? r.id)}:${r.status ? 1 : 0}/${String(r.floor_status ?? "-")}/${String(r.lock_status ?? "-")}/${String(r.current_inventory ?? "-")}`;
            })
            .join(" "),
          PROBE_MAX_CHARS,
        );
      }),
    );
  }
  // 3 (forts.). Status- och betalsättsfilter (sist: många anrop, lägst värde).
  for (let s = 0; s <= 12; s += 1)
    orders(`status ${s}`, { current_page: 1, per_page: 3, status: s });
  for (let t = 0; t <= 8; t += 1) {
    orders(`trade_type ${t}`, { current_page: 1, per_page: 3, trade_type: t });
  }

  return (await runTasks(tasks, 4, input.left)).flat();
}

export interface WebProbeInput {
  /**
   * Öppnar webbpanelens klient (högst en inloggning; samma klient som reservvägen). null =
   * ingen webbinloggning sparad eller brytaren är öppen. Kastar när inloggningen nekas.
   */
  open: () => Promise<AwishWebApi | null>;
  /** Anropas när inloggningen nekades (brytaren öppnas så att den inte provas igen). */
  onSigninFailed?: (error: unknown) => Promise<void>;
  now: Date;
  left: () => number;
}

export interface WebProbeResult {
  entries: ProbeEntry[];
  /** true = en inloggning provades (eller fanns redan) i den här körningen. */
  attempted: boolean;
}

function dateOnly(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Webbpanelens del (B2 punkt 1, 2, 3, 4, 8 och currentDailySale). */
export async function webProbe(input: WebProbeInput): Promise<WebProbeResult> {
  let client: AwishWebApi | null;
  try {
    client = await withTimeout(input.open(), Math.max(0, input.left()));
  } catch (error) {
    try {
      await input.onSigninFailed?.(error);
    } catch {
      // Brytaren är bara ett skydd; provet fortsätter.
    }
    return { entries: [{ q: "web Signin", r: probeError(error) }], attempted: true };
  }
  if (!client) {
    return {
      entries: [{ q: "web", r: "ingen webbinloggning eller webbpanelens brytare är öppen" }],
      attempted: false,
    };
  }
  const read = client.probeRead?.bind(client);
  if (!read) return { entries: [{ q: "web", r: "probeRead saknas" }], attempted: true };
  const q = (op: AwishProbeOperation, vars: Record<string, unknown>) => read(op, vars);
  const machineIds = [...PROBE_MACHINE_IDS];
  const range = {
    started_at: dateOnly(PROBE_CUTOFF_MS),
    ended_at: dateOnly(input.now.getTime() + 86_400_000),
  };
  const page = { per_page: 50, current_page: 1 };
  const tasks: ProbeTask[] = [
    () =>
      item("web deliveryLogs", async () => {
        const d = obj(
          (
            await q("DeliveryLogs", {
              input: { machine_ids: machineIds, status: null, ...range, ...page },
            })
          ).deliveryLogs,
        );
        return summarizeDeliveryLogs(list(d.data), d.total ?? null);
      }),
    ...machineIds.map((id): ProbeTask => async () => {
      try {
        const d = obj((await q("MachineLogs", { machine_id: id, input: page })).machineLogs);
        const { summary, samples } = summarizeMachineLogs(list(d.data), d.total ?? null);
        return [
          { q: `web machineLogs ${id}`, r: summary },
          ...samples.map((s) => ({ q: `web machineLogs ${id} ${s.method}`, r: s.r })),
        ];
      } catch (error) {
        return [{ q: `web machineLogs ${id}`, r: probeError(error) }];
      }
    }),
    () =>
      item("web restocks", async () => {
        const d = obj(
          (
            await q("Restocks", {
              input: { machine_ids: machineIds, transaction_type: null, ...range, ...page },
            })
          ).restocks,
        );
        return summarizeRows(
          list(d.data),
          [
            "id",
            "machine_id",
            "addr",
            "code",
            "prev_inventory",
            "current_inventory",
            "transaction_type",
            "source_type",
            "created_at",
          ],
          { total: d.total ?? null },
        );
      }),
    () =>
      item("web ordersLite", async () => {
        const d = obj(
          (await q("OrdersLite", { input: { machine_ids: machineIds, ...range, ...page } }))
            .ordersLite,
        );
        return summarizeRows(
          list(d.data),
          [
            "id",
            "status",
            "trade_type",
            "machine_id",
            "pay_time",
            "created_at",
            "amount",
            "payment_platform_name",
          ],
          { total: d.total ?? null },
        );
      }),
    () =>
      item("web currentDailySale", async () =>
        clipJson((await q("CurrentDailySale", { machine_ids: machineIds })).currentDailySale),
      ),
    ...machineIds.map(
      (id): ProbeTask =>
        () =>
          item(`web machine ${id}`, async () => clipJson((await q("Machine", { id })).machine)),
    ),
  ];
  return { entries: (await runTasks(tasks, 3, input.left)).flat(), attempted: true };
}
