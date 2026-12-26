"use client";

import Link from "next/link";
import { useId, useState, type ReactNode } from "react";

import { Button } from "@/components/v2/button";
import {
  inWindow,
  PROBLEM_TEXT,
  START_AREAS,
  type Areas,
  type SmartView,
} from "@/server/kamera/smart-model";
import type { SmartInput, SmartReply } from "@/server/kamera/smart";

import { AreaEditor } from "./camera-areas";

const HOURS = Array.from({ length: 24 }, (_, h) => `${String(h).padStart(2, "0")}:00`);

const when = (iso: string) => {
  const at = new Date(iso);
  const day = (d: Date) => d.toLocaleDateString("sv-SE", { timeZone: "Europe/Stockholm" });
  const time = at.toLocaleTimeString("sv-SE", {
    timeZone: "Europe/Stockholm",
    hour: "2-digit",
    minute: "2-digit",
  });
  if (day(at) === day(new Date())) return time;
  const date = at.toLocaleDateString("sv-SE", {
    timeZone: "Europe/Stockholm",
    day: "numeric",
    month: "short",
  });
  return `${date} ${time}`;
};

type Tone = "ok" | "bad" | "wait";

/** Kameravaktens läge i en mening. */
function watchStatus(view: SmartView): { tone: Tone; text: string } | null {
  if (!view.watch) return null;
  const { problem, at } = view.state;
  if (problem) return { tone: "bad", text: PROBLEM_TEXT[problem].title };
  return at
    ? { tone: "ok", text: `Allt ser bra ut · kollad ${when(at)}` }
    : { tone: "wait", text: "Första kontrollen är snart" };
}

function shelfStatus(view: SmartView): { tone: Tone; text: string } | null {
  if (!view.shelf) return null;
  const { empty = [], maybe = [], shelfAt, shelfOk, shelfNote } = view.state;
  if (empty.length > 0) {
    return {
      tone: "bad",
      text: `Ser tomt ut: fack ${empty.map((l) => l.slotNo).join(", ")}`,
    };
  }
  if (!shelfAt) return { tone: "wait", text: "Läses vid nästa kontroll" };
  if (shelfNote === "budget") return { tone: "wait", text: "Månadens AI-tak är nått" };
  if (!shelfOk) {
    return {
      tone: "wait",
      text:
        shelfNote === "ai"
          ? `AI-tjänsten svarade inte ${when(shelfAt)}`
          : `Facken syns inte tillräckligt bra · ${when(shelfAt)}`,
    };
  }
  if (maybe.length > 0) {
    return { tone: "wait", text: `Fack ${maybe.join(", ")} kan vara tomt, kollas igen` };
  }
  return { tone: "ok", text: `Inget fack ser tomt ut · läst ${when(shelfAt)}` };
}

function motionStatus(view: SmartView): { tone: Tone; text: string } | null {
  if (!view.motion.on) return null;
  if (view.state.motionFailed) return { tone: "bad", text: "Når inte kamerans händelser just nu" };
  const last = view.events[0];
  if (!inWindow(new Date(), view.motion.from, view.motion.to, "Europe/Stockholm")) {
    return { tone: "wait", text: `Vilar nu. Börjar kl. ${view.motion.from}` };
  }
  return last
    ? {
        tone: "ok",
        text: `Senast ${when(last.at)}: ${last.kind === "person" ? "en person" : "rörelse"}`,
      }
    : { tone: "ok", text: "Vaktar nu. Inget har hänt än" };
}

export function CameraSmart({ machineId, initial }: { machineId: string; initial: SmartView }) {
  const [view, setView] = useState(initial);
  const [busy, setBusy] = useState<SmartInput["do"] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tested, setTested] = useState(false);
  const [image, setImage] = useState<string | null>(null);
  /** Slås på när rutorna har sparats. */
  const [after, setAfter] = useState<"vakt" | "hyllor" | null>(null);

  async function send(input: SmartInput): Promise<boolean> {
    setBusy(input.do);
    setError(null);
    try {
      const response = await fetch(`/api/kamera/${machineId}/smart`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
      const body = (await response.json()) as SmartReply | { error: string };
      if (!response.ok || !("ok" in body) || !body.ok) {
        setError("error" in body ? body.error : "Något gick fel. Försök igen.");
        return false;
      }
      setView(body.view);
      if (body.image) setImage(body.image);
      return true;
    } catch {
      setError("Ingen kontakt med Binderlab. Försök igen.");
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function save(areas: Areas) {
    if (!(await send({ do: "rutor", areas, on: after }))) return;
    setImage(null);
    setAfter(null);
  }

  function flip(what: "vakt" | "hyllor", on: boolean) {
    if (on && !view.ready) {
      setAfter(what);
      void send({ do: "bild" });
    } else void send({ do: what, on });
  }

  const motion = (patch: Partial<SmartView["motion"]>) =>
    void send({ do: "rorelse", ...view.motion, ...patch });

  if (image) {
    return (
      <div className="cam-smart">
        <AreaEditor
          image={image}
          start={view.areas ?? START_AREAS}
          busy={busy !== null}
          onSave={(areas) => void save(areas)}
          onNew={() => void send({ do: "bild" })}
          onCancel={() => {
            setImage(null);
            setAfter(null);
          }}
        />
        <Problem error={error} />
      </div>
    );
  }

  return (
    <div className="cam-smart" data-testid="camera-smart">
      <Feature
        title="Kameravakten"
        about="Säger till om skärmen är svart, något står i vägen eller kameran slutar svara."
        on={view.watch}
        busy={busy !== null}
        onChange={(on) => flip("vakt", on)}
        status={watchStatus(view)}
      >
        {view.watch && view.state.problem ? (
          <p className="cam-hint">{PROBLEM_TEXT[view.state.problem].help}</p>
        ) : null}
      </Feature>

      <Feature
        title="Rörelsenotis"
        about="Notis i telefonen när kameran ser en person under tiderna du väljer. Rita en zon framför automaten i Eufy-appen, så räknas inte de som går förbi."
        on={view.motion.on}
        busy={busy !== null}
        onChange={(on) => motion({ on })}
        status={motionStatus(view)}
      >
        {view.motion.on ? (
          <>
            <div className="cam-times">
              <Time
                label="Från"
                value={view.motion.from}
                disabled={busy !== null}
                onChange={(from) => motion({ from })}
              />
              <Time
                label="Till"
                value={view.motion.to}
                disabled={busy !== null}
                onChange={(to) => motion({ to })}
              />
              {view.motion.from === view.motion.to ? <span>Dygnet runt</span> : null}
            </div>
            <div className="cam-acts">
              {view.motion.from === view.motion.to ? null : (
                <Button
                  size="sm"
                  disabled={busy !== null}
                  onClick={() => motion({ from: "00:00", to: "00:00" })}
                >
                  Vakta dygnet runt
                </Button>
              )}
              <Button
                size="sm"
                disabled={busy !== null}
                onClick={async () => setTested(await send({ do: "prov" }))}
              >
                Skicka provnotis
              </Button>
            </div>
            {tested && !error ? (
              <p className="cam-hint" role="status">
                Skickad. Den ska synas på telefonen inom några sekunder.
              </p>
            ) : null}
            {view.hasDevice ? null : (
              <p className="cam-hint">
                Notiser är inte på i den här appen än.{" "}
                <Link prefetch={false} href="/drift/larm">
                  Slå på dem under Larm
                </Link>
              </p>
            )}
            {view.events.length > 1 ? (
              <ul className="cam-events" aria-label="Senaste händelserna">
                {view.events.map((e) => (
                  <li key={`${e.kind}${e.at}`}>
                    <span>{e.kind === "person" ? "Person" : "Rörelse"}</span>
                    <time dateTime={e.at}>{when(e.at)}</time>
                  </li>
                ))}
              </ul>
            ) : null}
          </>
        ) : null}
      </Feature>

      {view.canRead ? (
        <Feature
          title="Läs hyllorna"
          about="AI tittar på glaset två gånger om dagen och säger till om ett fack ser tomt ut fast det ska finnas packar. Bara glasrutan skickas till AI-tjänsten."
          on={view.shelf}
          busy={busy !== null}
          onChange={(on) => flip("hyllor", on)}
          status={shelfStatus(view)}
        />
      ) : null}

      <Problem error={error} />
      {busy === "bild" || busy === "kolla" || busy === "rorelse" ? (
        <p className="cam-wait" role="status">
          <span className="cam-spin" aria-hidden="true" />
          {busy === "bild"
            ? "Hämtar en bild från kameran …"
            : busy === "kolla"
              ? "Tittar på automaten …"
              : "Kopplar kamerans händelser …"}
        </p>
      ) : view.ready ? (
        <div className="cam-acts">
          <Button size="sm" onClick={() => void send({ do: "kolla" })} disabled={busy !== null}>
            Kolla nu
          </Button>
          <Button
            size="sm"
            variant="quiet"
            onClick={() => void send({ do: "bild" })}
            disabled={busy !== null}
          >
            Ändra rutorna
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function Problem({ error }: { error: string | null }) {
  return error ? (
    <p className="cam-err" role="alert">
      {error}
    </p>
  ) : null;
}

function Feature({
  title,
  about,
  on,
  busy,
  onChange,
  status,
  children,
}: {
  title: string;
  about: string;
  on: boolean;
  busy: boolean;
  onChange: (on: boolean) => void;
  status: { tone: Tone; text: string } | null;
  children?: ReactNode;
}) {
  const id = useId();
  return (
    <section className="cam-f" aria-labelledby={id}>
      <div className="cam-f-hd">
        <div>
          <h3 id={id}>{title}</h3>
          <p>{about}</p>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-labelledby={id}
          className="cam-sw"
          disabled={busy}
          onClick={() => onChange(!on)}
        />
      </div>
      {status ? <WatchLine {...status} /> : null}
      {children}
    </section>
  );
}

/** Under bilden på Hem: ett tomt fack visas före att allt ser bra ut. */
export function WatchFoot({ view }: { view: SmartView }) {
  const shelf = shelfStatus(view);
  const line = shelf?.tone === "bad" && !view.state.problem ? shelf : watchStatus(view);
  return line ? (
    <div className="cam-foot">
      <WatchLine {...line} />
    </div>
  ) : null;
}

function WatchLine({ tone, text }: { tone: Tone; text: string }) {
  return (
    <p className="cam-st" data-tone={tone}>
      <i aria-hidden="true" />
      <span suppressHydrationWarning>{text}</span>
    </p>
  );
}

function Time({
  label,
  value,
  disabled,
  onChange,
}: {
  label: string;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <label>
      {label}
      <select value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
        {(HOURS.includes(value) ? HOURS : [value, ...HOURS]).map((h) => (
          <option key={h}>{h}</option>
        ))}
      </select>
    </label>
  );
}
