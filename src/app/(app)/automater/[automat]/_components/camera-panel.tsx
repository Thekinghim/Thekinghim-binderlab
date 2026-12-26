"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";

import { Button } from "@/components/v2/button";
import { Card, CardBody } from "@/components/v2/card";
import { Field, Input, Select } from "@/components/v2/field";
import type { ConnectEvent } from "@/server/kamera/connect";
import type { SmartView } from "@/server/kamera/smart-model";

import { LiveView } from "./camera-live";
import { CameraSmart } from "./camera-smart";
import "./camera.css";

const COUNTRIES = [
  ["SE", "Sverige"],
  ["NO", "Norge"],
  ["DK", "Danmark"],
  ["FI", "Finland"],
  ["DE", "Tyskland"],
  ["GB", "Storbritannien"],
  ["US", "USA"],
] as const;

export function CameraPanel({
  machineId,
  connected,
  ready,
  smart,
}: {
  machineId: string;
  connected: boolean;
  ready: boolean;
  smart: SmartView | null;
}) {
  const [setup, setSetup] = useState(false);
  return (
    <Card
      id="kamera"
      title="Kamera"
      className="cam-card"
      actions={
        ready ? (
          <Button size="sm" variant="quiet" onClick={() => setSetup((v) => !v)}>
            {setup ? "Tillbaka" : "Byt konto"}
          </Button>
        ) : undefined
      }
    >
      {ready && !setup ? (
        <>
          <LiveView machineId={machineId} />
          {smart ? <CameraSmart machineId={machineId} initial={smart} /> : null}
        </>
      ) : (
        <CardBody>
          <Connect
            machineId={machineId}
            connected={connected}
            ready={ready}
            onDone={() => setSetup(false)}
          />
        </CardBody>
      )}
    </Card>
  );
}

type Question = Extract<ConnectEvent, { t: "fraga" }>;

function Connect({
  machineId,
  connected,
  ready,
  onDone,
}: {
  machineId: string;
  connected: boolean;
  ready: boolean;
  onDone: () => void;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [question, setQuestion] = useState<Question | null>(null);
  const [cameras, setCameras] = useState<{ serial: string; name: string }[] | null>(null);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);
  const base = `/api/kamera/${machineId}`;

  async function connect(body: object) {
    setBusy(true);
    setError(null);
    setCameras(null);
    abort.current = new AbortController();
    let settled = false;
    try {
      const response = await fetch(`${base}/koppla`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: abort.current.signal,
      });
      if (!response.ok || !response.body) {
        const answer = (await response.json().catch(() => null)) as { error?: string } | null;
        settled = true;
        setError(answer?.error ?? "Något gick fel. Försök igen.");
        return;
      }
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let text = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        text += value;
        const lines = text.split("\n");
        text = lines.pop() ?? "";
        for (const line of lines) {
          if (!line) continue;
          const event = JSON.parse(line) as ConnectEvent;
          setQuestion(event.t === "fraga" ? event : null);
          if (event.t === "fraga") continue;
          settled = true;
          if (event.t === "fel") setError(event.error);
          if (event.t === "valj") setCameras(event.cameras);
          if (event.t === "klar") {
            router.refresh();
            onDone();
          }
        }
      }
    } catch {
      // Hanteras nedan: inget svar kom.
    } finally {
      if (!abort.current?.signal.aborted) {
        if (!settled) setError("Kontakten bröts. Försök igen.");
        setQuestion(null);
        setBusy(false);
      }
    }
  }

  async function answer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = String(new FormData(event.currentTarget).get("kod") ?? "").trim();
    if (!question || !text) return;
    const { id } = question;
    const response = await fetch(`${base}/svar`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, text }),
    }).catch(() => null);
    if (response?.ok) setQuestion(null);
    else setError("Koden kunde inte skickas. Försök igen.");
  }

  if (question) {
    return (
      <form className="cam-form" onSubmit={(e) => void answer(e)} key={question.id}>
        {question.kind === "captcha" && question.image?.startsWith("data:image/") ? (
          // eslint-disable-next-line @next/next/no-img-element -- bildkoden kommer som data-URL
          <img src={question.image} alt="Bildkod från Eufy" className="cam-code" />
        ) : null}
        <Field
          label={question.kind === "captcha" ? "Skriv tecknen i bilden" : "Skriv koden från Eufy"}
          hint={
            question.kind === "2fa" ? "Eufy har skickat en kod till kontots e-post." : undefined
          }
          error={
            error ?? (question.retry ? "Det var fel tecken. Prova den nya bilden." : undefined)
          }
        >
          {(p) => <Input {...p} name="kod" autoComplete="one-time-code" autoFocus maxLength={40} />}
        </Field>
        <Button type="submit" variant="act" size="lg">
          Fortsätt
        </Button>
      </form>
    );
  }

  if (cameras) {
    return (
      <div className="cam-form">
        <p>Vilken kamera sitter vid den här automaten?</p>
        {cameras.map((c) => (
          <Button
            key={c.serial}
            size="lg"
            pending={busy}
            onClick={() => void connect({ serial: c.serial })}
          >
            {c.name}
          </Button>
        ))}
      </div>
    );
  }

  return (
    <form
      className="cam-form"
      onSubmit={(e) => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        void connect({
          email: String(data.get("eufy-epost") ?? ""),
          password: String(data.get("eufy-losenord") ?? ""),
          country: String(data.get("eufy-land") ?? ""),
        });
      }}
    >
      <p>Logga in med Eufy-kontot, så visas kameran direkt här. Lösenordet sparas krypterat.</p>
      <Field label="E-post till Eufy-kontot">
        {(p) => <Input {...p} name="eufy-epost" type="email" autoComplete="off" required />}
      </Field>
      <Field label="Lösenord till Eufy-kontot">
        {(p) => <Input {...p} name="eufy-losenord" type="password" autoComplete="off" required />}
      </Field>
      <Field label="Kontots land">
        {(p) => (
          <Select {...p} name="eufy-land" defaultValue="SE">
            {COUNTRIES.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </Select>
        )}
      </Field>
      {error ? (
        <p className="cam-err" role="alert">
          {error}
        </p>
      ) : null}
      <div className="cam-acts">
        <Button type="submit" variant="act" size="lg" pending={busy}>
          {busy ? "Loggar in …" : "Koppla kameran"}
        </Button>
        {connected && !ready ? (
          <Button size="lg" disabled={busy} onClick={() => void connect({})}>
            Använd sparat konto
          </Button>
        ) : null}
        {ready ? (
          <Button
            size="lg"
            variant="quiet"
            disabled={busy}
            onClick={() =>
              void fetch(`${base}/koppla`, { method: "DELETE" }).then((r) => {
                if (!r.ok) return setError("Kameran kunde inte tas bort. Försök igen.");
                router.refresh();
                onDone();
              })
            }
          >
            Ta bort kameran
          </Button>
        ) : null}
      </div>
    </form>
  );
}
