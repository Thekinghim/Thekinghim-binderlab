/**
 * Påfyllningen till Awish: webbpanelen (som i dag) eller API:t, efter organisationens val
 * under Datakällor (awish_api_state.slot_writes_via):
 *
 *   web           pushMachinesToAwish (webbpanelen), standard
 *   api           pushMachinesViaApi (gRPC, signerat)
 *   api_then_web  API:t; automater som misslyckades (inte med okänt utfall) går via webbpanelen
 *
 * API:t används bara när signeringen är testad (sign_status 'ok'); annars webbpanelen. Är
 * API-vägen av just nu (ingen adress svarar, obekräftat versionsbyte, styrningen avstängd)
 * går hela påfyllningen via webbpanelen i båda API-lägena, så att den alltid loggas som
 * skickad eller väntande och nästa synk inte sänker antalen igen.
 * Samma signatur som pushMachinesToAwish, så att anroparna bara byter import.
 *
 * Reserven i läget Webbpanelen: går webbpanelen inte att använda tar API:t (gRPC,
 * UpdateProduct med bara antalet) påfyllningen, med samma plan och samma loggar:
 *
 *   - brytaren för webbpanelen är öppen (nekad inloggning 6 h, 429 5 min) eller
 *     webbinloggningen saknas: API:t direkt, ingen inloggning i webbpanelen,
 *   - webbpanelen nekar inloggningen (auth) eller begränsar anropen (rate_limited) under
 *     sändningen: automaterna som felade skickas via API:t.
 *
 * Reserven kräver att signeringen inte har nekats (sign_status inte 'failed') och att inget
 * versionsbyte väntar (apiPushFallbackReady). Är API-vägen av blir allt som förut: webbpanelen,
 * och de som inte gick fram väntar. AWISH_PUSH_API_FALLBACK=false stänger av reserven.
 */

import "server-only";

import { getServiceDb } from "@/db/client";

import { AwishApiError } from "../grpc-client";
import { breakerOpen } from "../health";
import { awishSourceOf } from "../marketing";
import {
  loadWebSource,
  pushMachinesToAwish,
  readWebCredentials,
  type MachinePushResult,
  type WebPushDeps,
  type WebPushResult,
} from "../web-service";
import { apiPushFallbackReady, pushMachinesViaApi } from "./api-push";
import type { ControlDeps } from "./connect";
import { loadApiState } from "./state";

export type RefillPushDeps = WebPushDeps & {
  control?: ControlDeps;
  /** Användaren som startade påfyllningen (för loggen). */
  actorId?: string | null;
};

/** Vägen för påfyllningen just nu. */
export async function refillPushVia(
  organizationId: string,
  deps: Pick<RefillPushDeps, "serviceDb"> = {},
): Promise<"web" | "api" | "api_then_web"> {
  const db = deps.serviceDb ?? getServiceDb();
  try {
    const source = await awishSourceOf(db, organizationId);
    if (!source) return "web";
    const state = await loadApiState(db, organizationId, source.id);
    if (!state || state.signStatus !== "ok") return "web";
    return state.slotWritesVia;
  } catch (error) {
    console.error(
      "[awish] kunde inte läsa påfyllningens väg",
      error instanceof Error ? error.name : "fel",
    );
    return "web";
  }
}

export async function pushRefillToAwish(
  organizationId: string,
  machineIds: readonly string[],
  deps: RefillPushDeps = {},
): Promise<WebPushResult> {
  const via = await refillPushVia(organizationId, deps);
  if (via === "web") return pushViaWebWithApiFallback(organizationId, machineIds, deps);

  const api = await pushMachinesViaApi(organizationId, machineIds, {
    ...deps.control,
    serviceDb: deps.serviceDb,
    withPending: deps.withPending,
    dryRun: deps.dryRun,
    actorId: deps.actorId ?? null,
  });
  // API-vägen av (inte bara "inga automater"): webbpanelen tar allt, i båda API-lägena.
  if (api.status === "off" && api.reason !== "no_source") {
    return pushMachinesToAwish(organizationId, machineIds, deps);
  }
  if (via === "api") {
    return {
      status: api.status,
      ...(api.reason ? { reason: api.reason } : {}),
      machines: api.machines,
    };
  }
  // api_then_web: bara de som misslyckades (inte med okänt utfall) går via webben.
  if (api.status === "off") return pushMachinesToAwish(organizationId, machineIds, deps);
  const unknown = new Set(api.unknownMachineIds);
  const retry = api.machines
    .filter((m) => m.status === "error" && !unknown.has(m.machineId))
    .map((m) => m.machineId);
  if (retry.length === 0) return { status: api.status, machines: api.machines };
  const web = await pushMachinesToAwish(organizationId, retry, { ...deps, withPending: false });
  if (web.status === "off") return { status: api.status, machines: api.machines };
  const byId = new Map(web.machines.map((m) => [m.machineId, m]));
  return {
    status: "done",
    machines: api.machines.map((m) => byId.get(m.machineId) ?? m),
  };
}

/** Felen i webbpanelen som gäller hela kontot (inloggningen), inte en automat. */
const WEB_ACCOUNT_ERRORS: ReadonlySet<string> = new Set(["auth", "rate_limited"]);

/** Ersätter webbvägens rader med API-vägens för de automater som API:t tog. */
function mergeResults(
  web: readonly MachinePushResult[],
  api: readonly MachinePushResult[],
): MachinePushResult[] {
  const byId = new Map(api.map((m) => [m.machineId, m]));
  return web.map((m) => byId.get(m.machineId) ?? m);
}

/**
 * Läget Webbpanelen med API:t som reserv när webbpanelen inte går att använda (se ovan).
 * Provkörningen (dryRun) går alltid via webbpanelen som förut.
 */
export async function pushViaWebWithApiFallback(
  organizationId: string,
  machineIds: readonly string[],
  deps: RefillPushDeps = {},
): Promise<WebPushResult> {
  if (deps.dryRun) return pushMachinesToAwish(organizationId, machineIds, deps);
  const db = deps.serviceDb ?? getServiceDb();
  const env = deps.control?.env ?? process.env;
  const apiDeps = {
    ...deps.control,
    serviceDb: db,
    actorId: deps.actorId ?? null,
    allowUnverifiedSign: true,
  };

  // Webbpanelen går inte att använda just nu: API:t direkt (ingen ny inloggning som kunde
  // spärra kontot). Påfyllning till Awish måste vara påslagen (samma flagga som webbvägen).
  const source = await loadWebSource(db, organizationId);
  let apiTried = false;
  if (source?.enabled) {
    const blocked =
      (await breakerOpen(db, source.id, "push", "webbpanelen")) ||
      (await readWebCredentials(db, source.id)) === null;
    if (blocked && (await apiPushFallbackReady(db, organizationId, env))) {
      apiTried = true;
      const api = await pushMachinesViaApi(organizationId, machineIds, {
        ...apiDeps,
        withPending: deps.withPending,
      });
      if (api.status !== "off") return { status: api.status, machines: api.machines };
    }
  }

  const web = await pushMachinesToAwish(organizationId, machineIds, deps);
  if (web.status === "off") return web;
  const failed = web.machines
    .filter((m) => m.status === "error" && m.errorKind && WEB_ACCOUNT_ERRORS.has(m.errorKind))
    .map((m) => m.machineId);
  // API-vägen provades redan ovan och var av: inget nytt försök (ny adressprovning).
  if (failed.length === 0 || apiTried || !(await apiPushFallbackReady(db, organizationId, env))) {
    return web;
  }
  const failedOne = web.machines.find((m) => failed.includes(m.machineId));
  const api = await pushMachinesViaApi(organizationId, failed, {
    ...apiDeps,
    withPending: false,
    priorError: new AwishApiError(
      failedOne?.errorKind ?? "auth",
      failedOne?.error ?? "Awish nekade inloggningen.",
    ),
  });
  if (api.status === "off") return web;
  return { status: "done", machines: mergeResults(web.machines, api.machines) };
}

/**
 * För den automatiska körningen (cron): får väntande sändningar provas fast brytaren för
 * webbpanelen är öppen? Ja när API-reserven kan ta dem (pushRefillToAwish går då direkt via
 * API:t utan inloggning i webbpanelen). Kastar aldrig.
 */
export async function refillPushBypassesWebBreaker(
  organizationId: string,
  deps: Pick<RefillPushDeps, "serviceDb" | "control"> = {},
): Promise<boolean> {
  const db = deps.serviceDb ?? getServiceDb();
  try {
    if ((await refillPushVia(organizationId, deps)) !== "web") return false;
    return await apiPushFallbackReady(db, organizationId, deps.control?.env ?? process.env);
  } catch {
    return false;
  }
}
