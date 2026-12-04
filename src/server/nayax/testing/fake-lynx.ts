/**
 * Låtsas-Nayax (Lynx API) för tester: en HTTP-server på 127.0.0.1 med GET
 * /operational/v1/machines (ResultsLimit/ResultsOffset), /operational/v1/machines/{id}/lastSales
 * och /operational/v1/machines/{id}/status. Fel token ger 401. Testerna anropar aldrig Nayax.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeLynxMachine {
  MachineID: number;
  MachineName: string;
  MachineNumber?: string;
  SerialNumber?: string;
  DeviceSerialNumber?: string;
}

export interface FakeLynxSale {
  TransactionID: number;
  MachineID: number;
  MachineName?: string;
  SettlementValue: number;
  AuthorizationValue?: number;
  CurrencyCode?: string;
  ProductName?: string | null;
  CardBrand?: string;
  AuthorizationDateTimeGMT: string;
  SettlementDateTimeGMT?: string;
}

export interface FakeLynx {
  /** Bas-adressen som klienten får (…/operational). */
  readonly baseUrl: string;
  readonly machines: FakeLynxMachine[];
  readonly sales: Map<number, FakeLynxSale[]>;
  /** Alla anrop (sökväg), för att se vad klienten gjorde. */
  readonly calls: string[];
  /** Svara med den här statusen på allt (t.ex. 429 eller 500). */
  failWith: number | null;
  close(): Promise<void>;
}

export async function startFakeLynx(token: string): Promise<FakeLynx> {
  const state = {
    machines: [] as FakeLynxMachine[],
    sales: new Map<number, FakeLynxSale[]>(),
    calls: [] as string[],
    failWith: null as number | null,
  };
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    state.calls.push(url.pathname);
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== `Bearer ${token}`) {
      send(401, { message: "Unauthorized" });
      return;
    }
    if (state.failWith !== null) {
      send(state.failWith, { message: "Fel" });
      return;
    }
    if (req.method !== "GET") {
      send(405, {});
      return;
    }
    if (url.pathname === "/operational/v1/machines") {
      const limit = Number(url.searchParams.get("ResultsLimit") ?? 100);
      const offset = Number(url.searchParams.get("ResultsOffset") ?? 0);
      send(200, state.machines.slice(offset, offset + limit));
      return;
    }
    const m = /^\/operational\/v1\/machines\/(\d+)\/(lastSales|status)$/.exec(url.pathname);
    if (m) {
      const id = Number(m[1]);
      if (!state.machines.some((x) => x.MachineID === id)) {
        send(404, { message: "Not found" });
        return;
      }
      if (m[2] === "lastSales") {
        send(200, state.sales.get(id) ?? []);
      } else {
        const last = (state.sales.get(id) ?? []).at(-1);
        send(200, {
          MachineID: id,
          LastCashlesstransactionID: last?.TransactionID ?? null,
          LastCashlessSaleDateTime: last?.AuthorizationDateTimeGMT ?? null,
        });
      }
      return;
    }
    send(404, { message: "Not found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/operational`,
    get machines() {
      return state.machines;
    },
    get sales() {
      return state.sales;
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
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
