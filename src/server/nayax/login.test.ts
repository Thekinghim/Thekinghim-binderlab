/**
 * Nayax-inloggningen utan databas: tolkningen av svaret (token, fel uppgifter, spärr,
 * tvåsteg, captcha), ett enda anrop per försök, fältmappningen från Nayax-appen (MoMa) och att
 * lösenord och token aldrig står i ett besked. Mot låtsasservern; aldrig mot Nayax.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { lynxSalesToNayax } from "./lynx";
import {
  classifySignIn,
  createMomaClient,
  lynxSignIn,
  momaSaleToLynx,
  momaSignIn,
  nayaxCodeToSlot,
  signInBlocksOtherPaths,
  signInMessage,
  tokenExpiry,
  type SignInOutcome,
} from "./login";
import { startFakeNayaxLogin, type FakeNayaxLogin } from "./testing/fake-nayax-login";

vi.mock("server-only", () => ({}));

const { autoSignInDecision, manualSignInBlock, readLoginState, AUTO_SIGN_IN_INTERVAL_MS } =
  await import("./login-sync");

const USER = "agare@exempel.test";
const PASSWORD = "Hemligt-Lösen-123";

function jwt(exp: number): string {
  const b = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b({ alg: "HS256" })}.${b({ exp })}.signatur`;
}

describe("classifySignIn", () => {
  it("fel uppgifter: HTTP 200 {ok:false, minutesToUnlock:0}", () => {
    expect(classifySignIn(200, { ok: false, minutesToUnlock: 0.0 })).toEqual({
      kind: "bad_credentials",
    });
    expect(classifySignIn(401, { message: "Invalid" })).toEqual({ kind: "bad_credentials" });
  });

  it("spärr: minutesToUnlock > 0 (också med en token i svaret)", () => {
    expect(classifySignIn(200, { ok: false, minutesToUnlock: 14.5 })).toEqual({
      kind: "locked",
      minutesToUnlock: 14.5,
    });
    expect(classifySignIn(200, { token: "abcdefghij", minutesToUnlock: "3" })).toMatchObject({
      kind: "locked",
    });
  });

  it("tvåstegsverifiering vinner över en token", () => {
    expect(classifySignIn(200, { mfaRequired: true, token: "abcdefghijkl" })).toEqual({
      kind: "mfa",
    });
    expect(classifySignIn(200, { data: { twoFactorToken: "x" } })).toEqual({ kind: "mfa" });
    expect(classifySignIn(403, { message: "TOTP code required" })).toEqual({ kind: "mfa" });
    expect(classifySignIn(200, { ok: false, error: "Verification code sent" })).toEqual({
      kind: "mfa",
    });
    // En inställning är inget krav.
    expect(classifySignIn(200, { isMfaEnabled: false, token: "abcdefghijkl" })).toMatchObject({
      kind: "token",
    });
    expect(classifySignIn(200, { mfaEnabled: true, token: "abcdefghijkl" })).toMatchObject({
      kind: "token",
    });
    expect(classifySignIn(200, { notPermitted: false, token: "abcdefghijkl" })).toMatchObject({
      kind: "token",
    });
  });

  it("tvåsteg i ett statusord (OTP_REQUIRED, MFA_REQUIRED) känns igen", () => {
    expect(classifySignIn(200, { status: "OTP_REQUIRED" })).toEqual({ kind: "mfa" });
    expect(classifySignIn(200, { ok: false, message: "MFA_REQUIRED" })).toEqual({ kind: "mfa" });
    expect(classifySignIn(200, { result: { status: "otp-required" } })).toEqual({ kind: "mfa" });
  });

  it("fel uppgifter i en okänd form: aldrig ett försök till via Nayax-appen", () => {
    for (const [status, body] of [
      [200, { message: "Invalid username or password" }],
      [200, { error: "Wrong password" }],
      [200, { status: "INVALID_CREDENTIALS" }],
      [403, { message: "Login failed: incorrect password" }],
      [404, { errorMessage: "User not found" }],
    ] as const) {
      const o = classifySignIn(status, body);
      expect(o, JSON.stringify(body)).toEqual({ kind: "bad_credentials" });
      expect(signInBlocksOtherPaths(o)).toBe(true);
    }
    // Ett okänt svar utan nej är fortfarande okänt (Nayax-appen får provas en gång).
    expect(classifySignIn(200, { ok: true, message: "Welcome" })).toEqual({
      kind: "unknown",
      status: 200,
    });
  });

  it("captcha kringgås aldrig", () => {
    expect(classifySignIn(200, { recaptchaRequired: true })).toEqual({ kind: "captcha" });
    expect(classifySignIn(400, { message: "Captcha validation failed" })).toEqual({
      kind: "captcha",
    });
  });

  it("token i olika former (token, accessToken, access_token, jwt, nästlad, svarshuvud)", () => {
    for (const body of [
      { token: "tok-1234567890" },
      { accessToken: "tok-1234567890" },
      { access_token: "tok-1234567890" },
      { jwt: "tok-1234567890" },
      { ok: true, data: { user: { token: "tok-1234567890" } } },
    ]) {
      expect(classifySignIn(200, body)).toMatchObject({ kind: "token", token: "tok-1234567890" });
    }
    expect(
      classifySignIn(200, { ok: true }, new Headers({ authorization: "Bearer tok-1234567890" })),
    ).toMatchObject({ kind: "token", token: "tok-1234567890" });
  });

  it("okända former: inget gissas", () => {
    expect(classifySignIn(200, { ok: true })).toEqual({ kind: "unknown", status: 200 });
    expect(classifySignIn(200, null)).toEqual({ kind: "unknown", status: 200 });
    expect(classifySignIn(200, { token: "kort" })).toEqual({ kind: "unknown", status: 200 });
    expect(classifySignIn(404, {})).toEqual({ kind: "unknown", status: 404 });
    expect(classifySignIn(503, {})).toEqual({ kind: "server", status: 503 });
    expect(classifySignIn(429, {})).toEqual({ kind: "rate_limit" });
  });

  it("utgångstid: JWT exp, annars expiresIn", () => {
    const now = new Date("2026-12-04T10:00:00Z");
    expect(tokenExpiry(jwt(1_800_000_000), {}, now)?.toISOString()).toBe(
      new Date(1_800_000_000_000).toISOString(),
    );
    expect(tokenExpiry("opaque-token", { expiresIn: 3600 }, now)?.toISOString()).toBe(
      "2026-12-04T11:00:00.000Z",
    );
    expect(tokenExpiry("opaque-token", {}, now)).toBeNull();
  });

  it("vilka utfall stoppar nästa väg (MoMa)", () => {
    const stop: SignInOutcome[] = [
      { kind: "bad_credentials" },
      { kind: "locked", minutesToUnlock: 5 },
      { kind: "mfa" },
      { kind: "captcha" },
      { kind: "rate_limit" },
    ];
    for (const o of stop) expect(signInBlocksOtherPaths(o)).toBe(true);
    const go: SignInOutcome[] = [
      { kind: "unknown", status: 200 },
      { kind: "unknown", status: 404 },
      { kind: "network" },
      { kind: "server", status: 500 },
    ];
    for (const o of go) expect(signInBlocksOtherPaths(o)).toBe(false);
  });

  it("svenska besked: tvåsteg och spärr", () => {
    expect(signInMessage("lynx", { kind: "mfa" })).toBe(
      "Nayax kräver tvåstegsverifiering – be Nayax-supporten om API-behörighet.",
    );
    expect(signInMessage("moma", { kind: "locked", minutesToUnlock: 14.2 })).toMatch(
      /spärrat hos Nayax i 15 min/,
    );
  });
});

describe("ett försök mot låtsasservern", () => {
  let fake: FakeNayaxLogin;
  beforeAll(async () => {
    fake = await startFakeNayaxLogin(USER, PASSWORD);
    fake.machines.push({ MachineID: 9001, MachineName: "Automat 1" });
  });
  afterAll(async () => {
    await fake.close();
  });

  it("Lynx: rätt uppgifter ger en token, fel uppgifter ett nej; ett anrop var", async () => {
    const before = fake.signIns("lynx");
    const ok = await lynxSignIn(
      { username: USER, password: PASSWORD },
      { baseUrl: fake.lynxBaseUrl },
    );
    expect(ok.kind).toBe("token");
    const bad = await lynxSignIn(
      { username: USER, password: "fel" },
      { baseUrl: fake.lynxBaseUrl },
    );
    expect(bad).toEqual({ kind: "bad_credentials" });
    expect(fake.signIns("lynx") - before).toBe(2);
    expect(fake.signInBodies.at(-1)).toEqual({ usr: USER, pwd: "fel" });
  });

  it("ett serverfel eller ett nätverksfel ger inget nytt försök", async () => {
    fake.lynxSignIn = () => ({ status: 500, body: {} });
    const before = fake.signIns("lynx");
    expect(
      await lynxSignIn({ username: USER, password: PASSWORD }, { baseUrl: fake.lynxBaseUrl }),
    ).toEqual({ kind: "server", status: 500 });
    expect(fake.signIns("lynx") - before).toBe(1);
    fake.lynxSignIn = null;

    let calls = 0;
    const failing = (async () => {
      calls += 1;
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    expect(await momaSignIn({ username: USER, password: PASSWORD }, { fetch: failing })).toEqual({
      kind: "network",
    });
    expect(calls).toBe(1);
  });

  it("MoMa: {username, password}, token och automaterna", async () => {
    const r = await momaSignIn(
      { username: USER, password: PASSWORD },
      { baseUrl: fake.momaBaseUrl },
    );
    expect(r.kind).toBe("token");
    expect(fake.signInBodies.at(-1)).toEqual({ username: USER, password: PASSWORD });
    if (r.kind !== "token") return;
    expect(r.expiresAt).not.toBeNull();
    const api = createMomaClient(r.token, { baseUrl: fake.momaBaseUrl });
    expect(await api.machines()).toMatchObject([{ machineId: "9001", name: "Automat 1" }]);
    fake.momaSales.set(9001, [
      {
        transactionId: 555001,
        machineId: 9001,
        productName: "Surging Sparks(0)",
        settlementValue: 79,
        authorizationValue: 79,
        currencyCode: "SEK",
        authorizationTime: "2026-12-04T09:15:00",
        machineAuthorizationTime: "2026-12-04T10:15:00",
        settled: true,
        transactionStatusId: 1,
      },
    ]);
    const sales = await api.lastSales("9001");
    expect(sales).toMatchObject([{ transactionId: "555001", productCode: "A1" }]);
  });
});

describe("fältmappning från Nayax-appen (MoMa)", () => {
  it("avräknat köp → samma radform som Lynx", () => {
    const s = momaSaleToLynx(
      {
        transactionId: 777,
        machineId: 42,
        productName: "Prismatic Evolution (10)",
        authorizationValue: 129,
        settlementValue: 129,
        currencyCode: "sek",
        authorizationTime: "2026-12-04T08:00:00",
        machineAuthorizationTime: "2026-12-04T09:00:00",
        settled: true,
        transactionStatusId: 3,
      },
      "42",
    );
    expect(s).toMatchObject({
      transactionId: "777",
      machineId: "42",
      settlementValue: 129,
      productCode: "A11",
      at: new Date("2026-12-04T08:00:00Z"),
    });
    const [row] = lynxSalesToNayax([s!]);
    expect(row).toMatchObject({
      transactionId: "777",
      kind: "sale",
      amountOre: 12900,
      currency: "SEK",
      product: "Prismatic Evolution",
      productCode: "A11",
      paidAt: new Date("2026-12-04T08:00:00Z"),
      machine: { id: "42" },
    });
  });

  it("inte avräknat hoppas över; avräknat utan settlementValue tar auktoriserat belopp", () => {
    expect(
      momaSaleToLynx(
        {
          transactionId: 1,
          settled: false,
          settlementValue: 79,
          authorizationTime: "2026-12-04T08:00:00Z",
        },
        "1",
      ),
    ).toBeNull();
    expect(
      momaSaleToLynx(
        {
          transactionId: 2,
          settled: true,
          authorizationValue: 59,
          authorizationTime: "2026-12-04T08:00:00Z",
        },
        "1",
      ),
    ).toMatchObject({ settlementValue: 59 });
    // Automatens tid utan tidszon används inte (okänd zon): ingen tid, ingen rad.
    const noTime = momaSaleToLynx(
      {
        transactionId: 3,
        settled: true,
        settlementValue: 59,
        machineAuthorizationTime: "2026-12-04T08:00:00",
      },
      "1",
    );
    expect(lynxSalesToNayax([noTime!])).toEqual([]);
  });

  it("produktkod → fack", () => {
    expect(nayaxCodeToSlot(0)).toBe("A1");
    expect(nayaxCodeToSlot("1")).toBe("A2");
    expect(nayaxCodeToSlot(10)).toBe("A11");
    expect(nayaxCodeToSlot(11)).toBe("A12");
    expect(nayaxCodeToSlot(20)).toBe("A21");
    expect(nayaxCodeToSlot("x")).toBeNull();
    expect(nayaxCodeToSlot(null)).toBeNull();
  });
});

describe("hemligheter står aldrig i ett besked", () => {
  it("inget utfall nämner lösenordet eller token", () => {
    const token = "tok-HEMLIG-0123456789";
    const outcomes: SignInOutcome[] = [
      { kind: "token", token, expiresAt: null },
      { kind: "bad_credentials" },
      { kind: "locked", minutesToUnlock: 3 },
      { kind: "mfa" },
      { kind: "captcha" },
      { kind: "rate_limit" },
      { kind: "network" },
      { kind: "server", status: 502 },
      { kind: "unknown", status: 200 },
      { kind: "unknown", status: 403 },
    ];
    for (const o of outcomes) {
      for (const path of ["lynx", "moma"] as const) {
        const m = signInMessage(path, o);
        expect(m).not.toContain(token);
        expect(m).not.toContain(PASSWORD);
        expect(m).not.toContain(USER);
      }
    }
  });

  it("ett fel från MoMa-klienten innehåller inte token", async () => {
    const token = "tok-HEMLIG-0123456789";
    const fetch401 = (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch;
    const api = createMomaClient(token, { fetch: fetch401, baseUrl: "http://127.0.0.1:1" });
    const err = await api.machines().catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect(String(err)).not.toContain(token);
    expect(JSON.stringify(err)).not.toContain(token);
  });
});

describe("reglerna för automatisk inloggning (login-sync)", () => {
  const now = new Date("2026-12-04T12:00:00Z");
  const base = {
    username: USER,
    method: "moma",
    halted: false,
    lastSignInOk: true,
    lastSignInAt: "2026-12-04T05:00:00Z",
  };
  const state = (extra: Record<string, unknown> = {}) =>
    readLoginState({ nayax: { login: { ...base, ...extra } } });

  it("tillåten efter en lyckad inloggning och ingen automatisk de senaste 6 h", () => {
    expect(autoSignInDecision(state(), now)).toEqual({ allowed: true });
    expect(
      autoSignInDecision(
        state({
          lastAutoSignInAt: new Date(now.getTime() - AUTO_SIGN_IN_INTERVAL_MS).toISOString(),
        }),
        now,
      ),
    ).toEqual({ allowed: true });
  });

  it("högst en per 6 timmar", () => {
    const d = autoSignInDecision(state({ lastAutoSignInAt: "2026-12-04T07:00:00Z" }), now);
    expect(d.allowed).toBe(false);
    if (!d.allowed) expect(d.nextAt?.toISOString()).toBe("2026-12-04T13:00:00.000Z");
  });

  it("aldrig efter ett misslyckande, i stoppat läge, under en spärr eller otestad", () => {
    expect(autoSignInDecision(state({ lastSignInOk: false }), now).allowed).toBe(false);
    expect(autoSignInDecision(state({ halted: true }), now).allowed).toBe(false);
    expect(autoSignInDecision(state({ lockedUntil: "2026-12-04T12:30:00Z" }), now).allowed).toBe(
      false,
    );
    expect(autoSignInDecision(state({ method: null }), now).allowed).toBe(false);
    expect(autoSignInDecision(readLoginState({}), now).allowed).toBe(false);
  });

  it("ägarens test: nekas under en spärr och tätare än var 30:e sekund", () => {
    expect(manualSignInBlock(state({ halted: true, lastSignInOk: false }), now)).toBeNull();
    expect(manualSignInBlock(state({ lockedUntil: "2026-12-04T12:10:00Z" }), now)).toMatch(
      /spärrat hos Nayax i 10 min/,
    );
    expect(manualSignInBlock(state({ lastSignInAt: "2026-12-04T11:59:50Z" }), now)).toMatch(
      /halv minut/,
    );
    expect(manualSignInBlock(readLoginState({}), now)).toMatch(/Spara användarnamn/);
  });

  it("läget läser aldrig ut något lösenord", () => {
    const s = readLoginState({ nayax: { login: { ...base, pwd: PASSWORD, password: PASSWORD } } });
    expect(JSON.stringify(s)).not.toContain(PASSWORD);
  });
});
