/**
 * Låtsas-Nayax för inloggningen (tester): en HTTP-server på 127.0.0.1 med
 * - Lynx: POST /operational/v1/signin {usr, pwd}, GET /operational/v1/machines och
 *   /operational/v1/machines/{id}/lastSales med sessionstoken;
 * - Nayax-appen (MoMa): POST /moma/v1/auth/signin {username, password}, GET /moma/v1/machines
 *   och /moma/v1/machines/{id}/last-sales med sessionstoken.
 * Svaren på inloggningen går att byta (spärr, tvåsteg, captcha, okänt svar). Varje anrop
 * räknas, så att testerna ser exakt hur många inloggningar som gjordes. Testerna anropar
 * aldrig Nayax.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import type { FakeLynxMachine, FakeLynxSale } from "./fake-lynx";

export interface FakeSignInReply {
  status: number;
  body: unknown;
}

export interface FakeNayaxLogin {
  /** Lynx-bas (…/operational) och MoMa-bas (…/moma). */
  readonly lynxBaseUrl: string;
  readonly momaBaseUrl: string;
  readonly username: string;
  password: string;
  readonly machines: FakeLynxMachine[];
  readonly lynxSales: Map<number, FakeLynxSale[]>;
  readonly momaSales: Map<number, Record<string, unknown>[]>;
  /** Alla anrop: "POST /operational/v1/signin" osv. */
  readonly calls: string[];
  /** Alla kroppar som skickades till inloggningen (för att se att inget annat följde med). */
  readonly signInBodies: unknown[];
  /** Ersätter svaret på Lynx-inloggningen (null = standard). */
  lynxSignIn: ((body: Record<string, unknown>) => FakeSignInReply) | null;
  momaSignIn: ((body: Record<string, unknown>) => FakeSignInReply) | null;
  /** Lynx API svarar 403 (användaren saknar Lynx-rollen). */
  lynxForbidden: boolean;
  /** Utfärdade sessionstoken (en ny per lyckad inloggning). */
  readonly issued: string[];
  /** Gör alla utfärdade token ogiltiga (401 på nästa anrop). */
  expireSessions(): void;
  signIns(path?: "lynx" | "moma"): number;
  close(): Promise<void>;
}

export async function startFakeNayaxLogin(
  username: string,
  password: string,
): Promise<FakeNayaxLogin> {
  let counter = 0;
  const valid = new Set<string>();
  const state = {
    password,
    machines: [] as FakeLynxMachine[],
    lynxSales: new Map<number, FakeLynxSale[]>(),
    momaSales: new Map<number, Record<string, unknown>[]>(),
    calls: [] as string[],
    signInBodies: [] as unknown[],
    issued: [] as string[],
    lynxSignIn: null as FakeNayaxLogin["lynxSignIn"],
    momaSignIn: null as FakeNayaxLogin["momaSignIn"],
    lynxForbidden: false,
  };
  const issue = (prefix: string) => {
    counter += 1;
    const t = `${prefix}-session-${counter}-${Math.random().toString(36).slice(2)}`;
    valid.add(t);
    state.issued.push(t);
    return t;
  };

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    state.calls.push(`${req.method} ${url.pathname}`);
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      let body: Record<string, unknown> = {};
      try {
        body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as never) : {};
      } catch {
        body = {};
      }
      const authed = () => {
        const m = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "");
        return Boolean(m && valid.has(m[1]!));
      };

      if (req.method === "POST" && url.pathname === "/operational/v1/signin") {
        state.signInBodies.push(body);
        if (state.lynxSignIn) {
          const r = state.lynxSignIn(body);
          send(r.status, r.body);
          return;
        }
        if (body.usr === username && body.pwd === state.password) {
          send(200, { ok: true, token: issue("lynx") });
        } else {
          send(200, { ok: false, minutesToUnlock: 0.0 });
        }
        return;
      }
      if (req.method === "POST" && url.pathname === "/moma/v1/auth/signin") {
        state.signInBodies.push(body);
        if (state.momaSignIn) {
          const r = state.momaSignIn(body);
          send(r.status, r.body);
          return;
        }
        if (body.username === username && body.password === state.password) {
          send(200, { accessToken: issue("moma"), expiresIn: 3600 });
        } else {
          send(401, { message: "Invalid credentials" });
        }
        return;
      }
      if (req.method !== "GET") {
        send(405, {});
        return;
      }
      if (!authed()) {
        send(401, { message: "Unauthorized" });
        return;
      }
      if (url.pathname.startsWith("/operational/")) {
        if (state.lynxForbidden) {
          send(403, { message: "Forbidden" });
          return;
        }
        if (url.pathname === "/operational/v1/machines") {
          const limit = Number(url.searchParams.get("ResultsLimit") ?? 100);
          const offset = Number(url.searchParams.get("ResultsOffset") ?? 0);
          send(200, state.machines.slice(offset, offset + limit));
          return;
        }
        const m = /^\/operational\/v1\/machines\/(\d+)\/lastSales$/.exec(url.pathname);
        if (m) {
          send(200, state.lynxSales.get(Number(m[1])) ?? []);
          return;
        }
      }
      if (url.pathname === "/moma/v1/machines") {
        send(200, {
          data: state.machines.map((x) => ({ machineId: x.MachineID, machineName: x.MachineName })),
        });
        return;
      }
      const mm = /^\/moma\/v1\/machines\/(\d+)\/last-sales$/.exec(url.pathname);
      if (mm) {
        send(200, state.momaSales.get(Number(mm[1])) ?? []);
        return;
      }
      send(404, { message: "Not found" });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const root = `http://127.0.0.1:${port}`;
  return {
    lynxBaseUrl: `${root}/operational`,
    momaBaseUrl: `${root}/moma`,
    username,
    get password() {
      return state.password;
    },
    set password(v: string) {
      state.password = v;
    },
    get machines() {
      return state.machines;
    },
    get lynxSales() {
      return state.lynxSales;
    },
    get momaSales() {
      return state.momaSales;
    },
    get calls() {
      return state.calls;
    },
    get signInBodies() {
      return state.signInBodies;
    },
    get issued() {
      return state.issued;
    },
    get lynxSignIn() {
      return state.lynxSignIn;
    },
    set lynxSignIn(v) {
      state.lynxSignIn = v;
    },
    get momaSignIn() {
      return state.momaSignIn;
    },
    set momaSignIn(v) {
      state.momaSignIn = v;
    },
    get lynxForbidden() {
      return state.lynxForbidden;
    },
    set lynxForbidden(v: boolean) {
      state.lynxForbidden = v;
    },
    expireSessions() {
      valid.clear();
    },
    signIns(path) {
      return state.calls.filter((c) =>
        path === "lynx"
          ? c === "POST /operational/v1/signin"
          : path === "moma"
            ? c === "POST /moma/v1/auth/signin"
            : c.endsWith("/signin"),
      ).length;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
