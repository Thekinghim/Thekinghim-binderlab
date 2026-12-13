"use client";

import { useRouter } from "next/navigation";
import { useRef, useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/field";
import { Panel } from "@/components/ui/frame";
import { StatusGlyph, type Status } from "@/components/ui/status-tag";
import { useToast } from "@/components/ui/toast";
import { formatInt } from "@/lib/format";
import type { NayaxPanelData, NayaxUploadResult } from "@/server/nayax/manage";

import { formatWhen } from "../_lib/display";
import { nayaxFetchStatus } from "../_lib/source-status";
import { NayaxLoginSection } from "./nayax-login-section";
import {
  pollNayaxNow,
  saveNayaxToken,
  testNayaxConnection,
  uploadNayaxFile,
} from "../nayax-actions";

const ACCEPT =
  ".csv,.txt,.tsv,.xlsx,text/csv,text/plain,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

function kr(ore: number): string {
  return `${new Intl.NumberFormat("sv-SE", { maximumFractionDigits: 2 }).format(ore / 100)} kr`;
}

function plural(n: number, one: string, many: string): string {
  return `${formatInt(n)} ${n === 1 ? one : many}`;
}

function Row({ status, children }: { status: Status; children: React.ReactNode }) {
  return (
    <p className="flex items-start gap-2 text-sm text-muted">
      <StatusGlyph status={status} />
      <span>{children}</span>
    </p>
  );
}

/** Sammanfattningen efter en uppladdning, på ägarens språk. */
function UploadSummary({ result }: { result: NayaxUploadResult }) {
  const s = result.summary;
  const added = s.created + s.replacedGap;
  const skipped =
    result.skipped.declined +
    result.skipped.zero +
    result.skipped.otherCurrency +
    result.skipped.unknownStatus +
    result.skipped.invalid;
  return (
    <div className="flex flex-col gap-1.5 rounded-md border border-v2-line p-3" data-nayax-summary>
      <p className="text-v2-md font-[650] text-v2-ink">
        {added > 0
          ? `${plural(s.created, "nytt köp", "nya köp")} · ${kr(s.createdOre)}`
          : "Inga nya köp"}
      </p>
      <Row status="ok">
        {plural(s.matchedAwish, "köp fanns redan i Awish", "köp fanns redan i Awish")}
      </Row>
      {s.replacedGap > 0 ? (
        <Row status="ok">
          {plural(s.replacedGap, "köp ersatte ett uppskattat köp", "köp ersatte uppskattade köp")}{" "}
          (från saldot)
        </Row>
      ) : null}
      {s.alreadyKnown > 0 ? (
        <Row status="neutral">
          {plural(s.alreadyKnown, "köp var redan inläst", "köp var redan inlästa")}
        </Row>
      ) : null}
      {s.untitled > 0 ? (
        <Row status="warning">
          {plural(s.untitled, "nytt köp", "nya köp")} utan känd vara (räknas i försäljningen; varan
          sätts när Awish saldo visar vilken det var).
        </Row>
      ) : null}
      {s.unmapped > 0 ? (
        <Row status="warning">
          {plural(s.unmapped, "köp väntar", "köp väntar")} på att automaten kopplas
          {s.unmappedMachines.length > 0 ? ` (${s.unmappedMachines.join(", ")})` : ""}. Koppla den
          under Koppla automater ovan.
        </Row>
      ) : null}
      {s.refunded > 0 ? (
        <Row status="neutral">
          {plural(s.refunded, "återbetalat köp", "återbetalade köp")} räknas inte
          {s.refundedCounted > 0
            ? ` (${formatInt(s.refundedCounted)} redan inlästa: kontrollera dem i Order)`
            : ""}
          .
        </Row>
      ) : null}
      {s.gapsWithoutNayax > 0 ? (
        <Row status="warning">
          {plural(
            s.gapsWithoutNayax,
            "uppskattat köp (från saldot) finns inte",
            "uppskattade köp (från saldot) finns inte",
          )}{" "}
          hos Nayax under samma tid. Kontrollera dem i Order.
        </Row>
      ) : null}
      {skipped > 0 ? (
        <Row status="neutral">
          {plural(skipped, "rad räknades inte", "rader räknades inte")} (nekade, avbrutna, 0 kr
          eller oläsbara)
          {result.problems[0]
            ? `, t.ex. rad ${result.problems[0].line}: ${result.problems[0].message}`
            : ""}
          .
        </Row>
      ) : null}
      {result.warnings.map((w) => (
        <Row key={w} status="warning">
          {w}
        </Row>
      ))}
    </div>
  );
}

export function NayaxCard({
  data,
  demo,
  timeZone,
  now,
}: {
  data: NayaxPanelData;
  demo: boolean;
  timeZone: string;
  now: string;
}) {
  const router = useRouter();
  const toast = useToast();
  const [pending, start] = useTransition();
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<NayaxUploadResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [token, setToken] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);

  if (demo) {
    return (
      <Panel className="flex flex-col gap-2" id="nayax">
        <h3 className="text-v2-md font-[650] text-v2-ink">Nayax</h3>
        <p className="text-sm text-muted">
          Det här är en demo – kopplingar till Awish och andra tjänster är avstängda.
        </p>
      </Panel>
    );
  }

  const source = data.source;
  const nowDate = new Date(now);
  const when = (iso: string | null) => (iso ? formatWhen(iso, timeZone, nowDate) : "");

  const upload = () => {
    const file = fileRef.current?.files?.[0];
    if (!file) {
      setError("Välj en fil från Nayax.");
      return;
    }
    setBusy("upload");
    setError(null);
    start(async () => {
      try {
        const form = new FormData();
        form.set("file", file);
        const r = await uploadNayaxFile(form);
        if (r.ok) {
          setResult(r.data);
          if (fileRef.current) fileRef.current.value = "";
          router.refresh();
        } else {
          setResult(null);
          setError(r.error);
        }
      } finally {
        setBusy(null);
      }
    });
  };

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

  const tokenSaved = Boolean(source?.tokenSavedAt);
  const lynx = source?.lynx;
  // Ur Lynx-hämtningens eget läge: fel, stoppat schema (15 min utan hämtning) eller ok.
  const lynxState = lynx ? nayaxFetchStatus(lynx, nowDate) : "none";
  const lynxStatus: Status = !tokenSaved
    ? "neutral"
    : lynxState === "error" || lynxState === "stopped"
      ? "critical"
      : lynxState === "ok"
        ? "ok"
        : "neutral";

  return (
    <Panel className="flex flex-col gap-4" id="nayax">
      <div className="flex flex-col gap-1">
        <h3 className="text-v2-md font-[650] text-v2-ink">Nayax (kortläsaren)</h3>
        <p className="text-sm text-muted">
          Nayax drar pengarna för varje köp. Köp som Awish saknar läggs till från Nayax; köp som
          Awish redan har räknas inte två gånger.
        </p>
        {source && source.transactions > 0 ? (
          <Row status={source.unmapped > 0 ? "warning" : "ok"}>
            {plural(source.transactions, "köp inläst", "köp inlästa")}
            {source.latestPaidAt ? `, senaste ${when(source.latestPaidAt)}` : ""} ·{" "}
            {formatInt(source.created + source.replacedGap)} från Nayax ·{" "}
            {formatInt(source.matchedAwish)} fanns i Awish
            {source.unmapped > 0 ? ` · ${formatInt(source.unmapped)} väntar på automat` : ""}
            {source.untitled > 0 ? ` · ${formatInt(source.untitled)} utan känd vara` : ""}
          </Row>
        ) : null}
      </div>

      <form
        className="flex flex-col gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          upload();
        }}
      >
        <label className="flex flex-col gap-1 text-sm" htmlFor="nayax-fil">
          <span className="font-[600] text-v2-ink">Ladda upp köp från Nayax</span>
          <span className="text-muted">
            I Nayax Core: Reports → Transactions (eller Dynamic Transaction Monitor) → välj period →
            Export → Excel eller CSV. Välj filen här, också från telefonen.
          </span>
        </label>
        <input
          ref={fileRef}
          id="nayax-fil"
          name="file"
          type="file"
          accept={ACCEPT}
          className="text-sm text-v2-ink file:mr-3 file:rounded-md file:border file:border-v2-line file:bg-transparent file:px-3 file:py-2 max-md:min-h-11"
          disabled={pending}
        />
        <div>
          <Button type="submit" variant="primary" loading={busy === "upload"} disabled={pending}>
            Läs in köpen
          </Button>
        </div>
        {error ? (
          <p className="text-sm text-v2-crit-text" role="alert">
            {error}
          </p>
        ) : null}
        {result ? <UploadSummary result={result} /> : null}
      </form>

      <details className="flex flex-col gap-2">
        <summary className="cursor-pointer text-sm text-muted hover:text-fg">
          Nayax API (automatiskt var femte minut)
        </summary>
        <div className="mt-3 flex flex-col gap-3">
          <Row status={lynxStatus}>
            {!tokenSaved
              ? "Ingen token sparad. Utan token läses köpen bara från uppladdade filer."
              : lynxState === "error" && lynx?.lastErrorAt
                ? `Fungerar inte: ${lynx.lastError ?? "okänt fel"} (${when(lynx.lastErrorAt)})`
                : lynxState === "stopped" && lynx?.lastOkAt
                  ? `Har inte hämtat sedan ${when(lynx.lastOkAt)} – schemat går inte`
                  : lynx?.lastOkAt
                    ? `Hämtar köpen · senast ${when(lynx.lastOkAt)}${lynx.machines !== null ? ` · ${plural(lynx.machines, "automat", "automater")}` : ""}`
                    : `Token sparad${source?.tokenLast4 ? ` (…${source.tokenLast4})` : ""}, inte hämtat än`}
          </Row>
          <form
            className="flex flex-col gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              run("save", async () => {
                const r = await saveNayaxToken({ token });
                if (r.ok) setToken("");
                return r.ok
                  ? { ok: true, message: "Token sparad." }
                  : { ok: false, message: r.error };
              });
            }}
          >
            <Input
              label="Lynx-token"
              name="nayaxToken"
              type="password"
              autoComplete="new-password"
              spellCheck={false}
              value={token}
              placeholder={
                tokenSaved ? `Sparad${source?.tokenLast4 ? ` (…${source.tokenLast4})` : ""}` : ""
              }
              onChange={(e) => setToken(e.target.value)}
            />
            <p className="text-xs text-subtle">
              Nayax Core → ditt namn uppe till höger → Account Settings → Security and Login → User
              Tokens → Add Token → Lynx Token. Ingen push-kod från telefonen. Lynx API kan behöva
              slås på av Nayax support.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                type="submit"
                loading={busy === "save"}
                disabled={pending || token.trim() === ""}
              >
                Spara token
              </Button>
              <Button
                type="button"
                loading={busy === "test"}
                disabled={pending || !tokenSaved}
                onClick={() =>
                  run("test", async () => {
                    const r = await testNayaxConnection();
                    return r.ok
                      ? {
                          ok: true,
                          message: `Anslutningen fungerar: ${plural(r.data.machines.length, "automat", "automater")} hos Nayax.`,
                        }
                      : { ok: false, message: r.error };
                  })
                }
              >
                Testa anslutningen
              </Button>
              <Button
                type="button"
                loading={busy === "poll"}
                disabled={pending || !tokenSaved}
                onClick={() =>
                  run("poll", async () => {
                    const r = await pollNayaxNow();
                    return r.ok
                      ? {
                          ok: true,
                          message: `Hämtat från Nayax: ${plural(r.data.created, "nytt köp", "nya köp")}.`,
                        }
                      : { ok: false, message: r.error };
                  })
                }
              >
                Hämta nu
              </Button>
            </div>
          </form>
          {source?.lastImportAt ? (
            <p className="text-xs text-subtle">Senaste inläsning {when(source.lastImportAt)}.</p>
          ) : null}
        </div>
      </details>

      <NayaxLoginSection login={source?.login ?? null} when={when} now={nowDate.getTime()} />
    </Panel>
  );
}
