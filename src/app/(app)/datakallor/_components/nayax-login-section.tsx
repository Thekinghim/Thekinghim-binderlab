"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/field";
import { StatusGlyph, type Status } from "@/components/ui/status-tag";
import { useToast } from "@/components/ui/toast";
import { formatInt } from "@/lib/format";
import type { NayaxLoginPanel } from "@/server/nayax/manage";

import {
  deleteNayaxLogin,
  saveAndTestNayaxLogin,
  stopNayaxLogin,
  testNayaxLogin,
} from "../nayax-actions";
import { nayaxFetchStatus } from "../_lib/source-status";

type PathReport = { ok: boolean; outcome: string; message: string };
type TestData = {
  ok: boolean;
  method: "lynx-login" | "moma" | null;
  lynx: PathReport;
  moma: PathReport | null;
  machines: number;
  message: string;
  fetched: number;
  created: number;
};

const METHOD_NAME = { "lynx-login": "Lynx", moma: "Nayax-appen (MoMa)" } as const;

function Line({ status, children }: { status: Status; children: React.ReactNode }) {
  return (
    <p className="flex items-start gap-2 text-sm text-muted">
      <StatusGlyph status={status} />
      <span>{children}</span>
    </p>
  );
}

/** Utfallet per väg (Lynx, Nayax-appen) efter senaste testet. */
function PathReports({ lynx, moma }: { lynx: PathReport | null; moma: PathReport | null }) {
  if (!lynx && !moma) return null;
  return (
    <div className="flex flex-col gap-1 rounded-md border border-v2-line p-3" data-nayax-login-test>
      {lynx ? (
        <Line status={lynx.ok ? "ok" : "critical"}>
          <span className="font-[600] text-v2-ink">Lynx:</span> {lynx.message}
        </Line>
      ) : null}
      {moma ? (
        <Line status={moma.ok ? "ok" : "critical"}>
          <span className="font-[600] text-v2-ink">Nayax-appen:</span> {moma.message}
        </Line>
      ) : lynx && !lynx.ok ? (
        <Line status="neutral">
          <span className="font-[600] text-v2-ink">Nayax-appen:</span> inte provad (inget nytt
          försök efter det här svaret, så att kontot inte spärras).
        </Line>
      ) : null}
    </div>
  );
}

/**
 * "Nayax-inloggning (automatiskt)": ägarens användarnamn och lösenord hos Nayax. Lösenordet
 * visas aldrig; bara användarnamnet och läget. Se docs/nayax.md.
 */
export function NayaxLoginSection({
  login,
  when,
  now,
}: {
  login: NayaxLoginPanel | null;
  when: (iso: string | null) => string;
  /** Sidans tid (ms), samma på servern och i webbläsaren. */
  now: number;
}) {
  const router = useRouter();
  const toast = useToast();
  const [pending, start] = useTransition();
  const [busy, setBusy] = useState<string | null>(null);
  const [username, setUsername] = useState(login?.username ?? "");
  const [password, setPassword] = useState("");
  const [last, setLast] = useState<TestData | null>(null);

  const run = (kind: string, fn: () => Promise<{ ok: boolean; message: string }>) => {
    setBusy(kind);
    start(async () => {
      try {
        const r = await fn();
        toast({ title: r.message, tone: r.ok ? "ok" : "critical" });
        router.refresh();
      } finally {
        setBusy(null);
      }
    });
  };

  const testMessage = (d: TestData) =>
    d.ok
      ? `${d.message}${d.created > 0 ? ` ${formatInt(d.created)} nya köp hämtade.` : ""}`
      : d.message;

  // Bara ur inloggningens eget läge: stoppad, nyare fel, schemat går inte (15 min utan
  // hämtning) eller ok.
  const fetchState = login ? nayaxFetchStatus(login, new Date(now)) : "none";
  const status: Status = !login
    ? "neutral"
    : login.halted || fetchState === "stopped"
      ? "critical"
      : fetchState === "error"
        ? "warning"
        : fetchState === "ok"
          ? "ok"
          : "neutral";

  const nextAuto =
    login?.lastAutoSignInAt && !login.halted
      ? new Date(Date.parse(login.lastAutoSignInAt) + 6 * 3_600_000).toISOString()
      : null;

  return (
    <details className="flex flex-col gap-2" open={Boolean(login)} id="nayax-inloggning">
      <summary className="cursor-pointer text-sm text-muted hover:text-fg">
        Nayax-inloggning (automatiskt)
      </summary>
      <div className="mt-3 flex flex-col gap-3">
        <p className="text-xs text-subtle">
          Hämtar köpen var femte minut med ditt användarnamn och lösenord hos Nayax, när en
          Lynx-token inte räcker. Lösenordet sparas krypterat och visas aldrig. Appen loggar in en
          gång när du trycker på knappen; misslyckas en inloggning stoppas hämtningen tills du
          testar igen, så att kontot inte spärras hos Nayax.
        </p>

        <div className="flex flex-col gap-1" data-nayax-login-status>
          {!login ? (
            <Line status="neutral">Ingen inloggning sparad.</Line>
          ) : (
            <>
              <Line status={status}>
                {login.halted
                  ? `Stoppad: ${login.haltedReason ?? "okänt fel"}${login.haltedAt ? ` (${when(login.haltedAt)})` : ""}`
                  : login.method && login.lastSignInOk === true
                    ? `Hämtar köpen via ${METHOD_NAME[login.method]} som ${login.username}`
                    : login.method
                      ? `Inloggningen som ${login.username} pågår eller avbröts; tryck på ”Testa inloggning” om det dröjer`
                      : `Sparad för ${login.username}, inte testad än`}
              </Line>
              <Line
                status={
                  login.lastSignInOk === null ? "neutral" : login.lastSignInOk ? "ok" : "critical"
                }
              >
                {login.lastSignInAt
                  ? `Senaste inloggning ${when(login.lastSignInAt)}: ${login.lastSignInOk === null ? "pågår eller avbröts" : login.lastSignInOk ? "lyckades" : "misslyckades"}`
                  : "Ingen inloggning gjord än"}
              </Line>
              <Line
                status={
                  !login.lastOkAt
                    ? "neutral"
                    : !login.halted && fetchState === "stopped"
                      ? "critical"
                      : "ok"
                }
              >
                {login.lastOkAt && !login.halted && fetchState === "stopped"
                  ? `Har inte hämtat sedan ${when(login.lastOkAt)} – schemat går inte`
                  : login.lastOkAt
                    ? `Senaste hämtning ${when(login.lastOkAt)}${login.machines !== null ? ` · ${formatInt(login.machines)} ${login.machines === 1 ? "automat" : "automater"}` : ""}`
                    : "Ingen hämtning än"}
              </Line>
              {!login.halted &&
              login.lastError &&
              login.lastErrorAt &&
              (!login.lastOkAt || login.lastErrorAt > login.lastOkAt) ? (
                <Line status="warning">
                  {login.lastError} ({when(login.lastErrorAt)})
                </Line>
              ) : null}
              {login.lockedUntil && Date.parse(login.lockedUntil) > now ? (
                <Line status="critical">
                  Kontot är spärrat hos Nayax till {when(login.lockedUntil)}.
                </Line>
              ) : null}
              {nextAuto && Date.parse(nextAuto) > now ? (
                <p className="text-xs text-subtle">
                  Nästa automatiska inloggning tidigast {when(nextAuto)} (högst en per 6 timmar).
                </p>
              ) : null}
            </>
          )}
        </div>

        <PathReports
          lynx={last?.lynx ?? login?.lastTest?.lynx ?? null}
          moma={last ? last.moma : (login?.lastTest?.moma ?? null)}
        />

        <form
          className="flex flex-col gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            run("save-login", async () => {
              const r = await saveAndTestNayaxLogin({ username, password });
              setPassword("");
              if (!r.ok) return { ok: false, message: r.error };
              setLast(r.data);
              return { ok: r.data.ok, message: testMessage(r.data) };
            });
          }}
        >
          <Input
            label="Användarnamn hos Nayax"
            name="nayaxUsername"
            type="text"
            autoComplete="off"
            spellCheck={false}
            value={username}
            onChange={(e) => setUsername(e.target.value)}
          />
          <Input
            label="Lösenord hos Nayax"
            name="nayaxPassword"
            type="password"
            autoComplete="new-password"
            spellCheck={false}
            value={password}
            placeholder={login ? "Sparat (skriv ett nytt för att byta)" : ""}
            onChange={(e) => setPassword(e.target.value)}
          />
          <p className="text-xs text-subtle">
            Samma uppgifter som i Nayax Core. Kräver Nayax tvåstegsverifiering eller captcha kan
            appen inte logga in; be då Nayax-supporten om API-behörighet.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="submit"
              variant="primary"
              loading={busy === "save-login"}
              disabled={pending || username.trim() === "" || password === ""}
            >
              Spara och testa inloggning
            </Button>
            {login ? (
              <Button
                type="button"
                loading={busy === "test-login"}
                disabled={pending}
                onClick={() =>
                  run("test-login", async () => {
                    const r = await testNayaxLogin();
                    if (!r.ok) return { ok: false, message: r.error };
                    setLast(r.data);
                    return { ok: r.data.ok, message: testMessage(r.data) };
                  })
                }
              >
                Testa inloggning
              </Button>
            ) : null}
            {login && !login.halted ? (
              <Button
                type="button"
                variant="danger"
                loading={busy === "stop-login"}
                disabled={pending}
                onClick={() =>
                  run("stop-login", async () => {
                    const r = await stopNayaxLogin();
                    return r.ok
                      ? { ok: true, message: "Hämtningen via inloggningen är stoppad." }
                      : { ok: false, message: r.error };
                  })
                }
              >
                Stoppa
              </Button>
            ) : null}
            {login ? (
              <Button
                type="button"
                variant="ghost"
                loading={busy === "delete-login"}
                disabled={pending}
                onClick={() =>
                  run("delete-login", async () => {
                    const r = await deleteNayaxLogin();
                    if (r.ok) {
                      setUsername("");
                      setLast(null);
                    }
                    return r.ok
                      ? { ok: true, message: "Inloggningen till Nayax är borttagen." }
                      : { ok: false, message: r.error };
                  })
                }
              >
                Ta bort inloggningen
              </Button>
            ) : null}
          </div>
        </form>
      </div>
    </details>
  );
}
