"use client";

import { useEffect, useRef, useState } from "react";

import { playCamera, type PlayerState } from "./camera-player";
import { openSound, type CameraSound } from "./camera-sound";
import { MAX_ZOOM } from "./camera-zoom";
import { useAwake, useBigPicture } from "./use-big-picture";
import "./camera.css";

/** Så länge spelar bilden utan att någon rör sidan, sedan frågar vi (varje minut kostar). */
const IDLE_MS = 15 * 60_000;
/** På Hem får bilden stå på längre: sidan ligger ofta framme på datorn. */
const AUTO_IDLE_MS = 2 * 60 * 60_000;
const OUT_OF_VIEW_MS = 10_000;
/** Kommer inget ljud på så här lång tid har kameran troligen mikrofonen avstängd. */
const NO_SOUND_MS = 15_000;

/**
 * Livebilden. `auto` (Hem): börjar själv, vilar medan rutan eller appen inte syns och fortsätter
 * när den syns igen. Annars börjar den när någon trycker på Visa live.
 */
export function LiveView({
  machineId,
  name,
  auto = false,
}: {
  machineId: string;
  /** Visas i storskärm. */
  name?: string;
  auto?: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [on, setOn] = useState(auto);
  /** Syns rutan? Bara `auto` väntar på det. */
  const [seen, setSeen] = useState(!auto);
  const [state, setState] = useState<PlayerState>("ansluter");
  const [note, setNote] = useState<string | null>(null);
  const [big, setBig] = useState(false);
  /** Ljudet är alltid av från början, och stängs av när bilden stannar. */
  const [sound, setSound] = useState<"av" | "startar" | "på" | "saknas">("av");
  const player = useRef<ReturnType<typeof playCamera> | null>(null);
  const speaker = useRef<CameraSound | null>(null);
  const live = on && seen && state === "live";
  const { zoom, transform, handlers, step } = useBigPicture(box, canvas, big, setBig);
  useAwake(live);

  useEffect(() => {
    if (!auto || !box.current) return;
    let inView = false;
    let rest: ReturnType<typeof setTimeout> | undefined;
    const update = () => {
      clearTimeout(rest);
      if (document.visibilityState === "hidden") setSeen(false);
      else if (inView) setSeen(true);
      // Förbi i en bläddring: vänta lite, så att kameran inte ansluter om i onödan.
      else rest = setTimeout(() => setSeen(false), OUT_OF_VIEW_MS);
    };
    const io = new IntersectionObserver((entries) => {
      inView = entries.at(-1)!.isIntersecting;
      update();
    });
    io.observe(box.current);
    document.addEventListener("visibilitychange", update);
    return () => {
      clearTimeout(rest);
      io.disconnect();
      document.removeEventListener("visibilitychange", update);
    };
  }, [auto]);

  useEffect(() => {
    if (!on || !seen || !canvas.current) return;
    const pause = () => {
      setNote("Pausad. Tryck på Visa live för att fortsätta.");
      setOn(false);
    };
    const playing = playCamera(`/api/kamera/${machineId}/live`, canvas.current, {
      onState: setState,
      onFailed: (error) => {
        setNote(error);
        setOn(false);
      },
      onSound: () => setSound("på"),
    });
    player.current = playing;
    let idle: ReturnType<typeof setTimeout>;
    const awake = () => {
      clearTimeout(idle);
      idle = setTimeout(pause, auto ? AUTO_IDLE_MS : IDLE_MS);
    };
    awake();
    // Ingen tittar när appen ligger i bakgrunden: släpp kameran.
    const hidden = () => {
      if (!auto && document.visibilityState === "hidden") pause();
    };
    const events = ["pointerdown", "keydown", "scroll"] as const;
    events.forEach((e) => window.addEventListener(e, awake, { passive: true }));
    document.addEventListener("visibilitychange", hidden);
    return () => {
      playing.stop();
      player.current = null;
      speaker.current?.stop();
      speaker.current = null;
      setSound("av");
      clearTimeout(idle);
      events.forEach((e) => window.removeEventListener(e, awake));
      document.removeEventListener("visibilitychange", hidden);
    };
  }, [on, seen, auto, machineId]);

  useEffect(() => {
    if (sound !== "startar") return;
    const timer = setTimeout(() => setSound("saknas"), NO_SOUND_MS);
    return () => clearTimeout(timer);
  }, [sound]);

  const toggleSound = () => {
    if (speaker.current) {
      speaker.current.stop();
      speaker.current = null;
      setSound("av");
    } else {
      speaker.current = openSound();
      if (!speaker.current) return setSound("saknas");
      setSound("startar");
    }
    player.current?.setSound(speaker.current);
  };

  const start = () => {
    setNote(null);
    setState("ansluter");
    setOn(true);
  };

  return (
    <div
      ref={box}
      className="cam"
      data-state={!on ? "av" : live ? "live" : "ansluter"}
      data-big={big || undefined}
      data-testid="camera-live"
    >
      <div className="cam-stage" {...handlers}>
        <canvas
          ref={canvas}
          role="img"
          aria-label="Livebild från kameran vid automaten"
          style={{ transform }}
        />

        {live ? null : (
          <div className="cam-mid" role="status">
            {on ? (
              <>
                <span className="cam-spin" aria-hidden="true" />
                <p>{state === "ansluter" ? "Ansluter till kameran …" : "Ansluter igen …"}</p>
              </>
            ) : (
              <>
                <button type="button" className="cam-play" onClick={start} aria-label="Visa live">
                  <Icon name="play" />
                </button>
                <p>{note ?? "Visa live"}</p>
              </>
            )}
          </div>
        )}

        {live && (sound === "startar" || sound === "saknas") ? (
          <p className="cam-note" role="status">
            {sound === "startar"
              ? "Kopplar ljudet …"
              : "Inget ljud från kameran. Slå på mikrofonen i Eufy-appen."}
          </p>
        ) : null}

        <div className="cam-ui" data-ui>
          {live ? (
            <span className="cam-live">
              <i aria-hidden="true" /> Live
            </span>
          ) : null}
          {big ? (
            <>
              {name ? <span className="cam-name">{name}</span> : null}
              <button
                type="button"
                className="cam-b cam-x"
                onClick={() => setBig(false)}
                aria-label="Stäng storskärm"
              >
                <Icon name="close" />
              </button>
            </>
          ) : null}
          <div className="cam-bar">
            {big && live ? (
              <>
                <button
                  type="button"
                  className="cam-b"
                  onClick={() => step(1 / 1.6)}
                  disabled={zoom <= 1}
                  aria-label="Zooma ut"
                >
                  <Icon name="minus" />
                </button>
                <span className="cam-z" aria-live="polite">
                  {zoom.toLocaleString("sv-SE", { maximumFractionDigits: 1 })}×
                </span>
                <button
                  type="button"
                  className="cam-b"
                  onClick={() => step(1.6)}
                  disabled={zoom >= MAX_ZOOM}
                  aria-label="Zooma in"
                >
                  <Icon name="plus" />
                </button>
              </>
            ) : null}
            {live ? (
              <button
                type="button"
                className="cam-b"
                onClick={toggleSound}
                aria-label="Ljud"
                aria-pressed={sound !== "av"}
              >
                <Icon name={sound === "av" ? "mute" : "sound"} />
              </button>
            ) : null}
            {on ? (
              <button
                type="button"
                className="cam-b"
                onClick={() => setOn(false)}
                aria-label="Pausa"
              >
                <Icon name="pause" />
              </button>
            ) : null}
            {live && !big ? (
              <button
                type="button"
                className="cam-b"
                onClick={() => setBig(true)}
                aria-label="Storskärm"
              >
                <Icon name="big" />
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

const PATHS = {
  play: "M8 5.5v13l10.5-6.5z",
  pause: "M8 5v14M16 5v14",
  big: "M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5",
  sound: "M4 9.5v5h3.5L12 18.5v-13L7.5 9.5zM15.5 9a4.2 4.2 0 0 1 0 6M18 6.5a7.8 7.8 0 0 1 0 11",
  mute: "M4 9.5v5h3.5L12 18.5v-13L7.5 9.5zM16 9.5l5 5M21 9.5l-5 5",
  close: "M6 6l12 12M18 6L6 18",
  plus: "M12 5v14M5 12h14",
  minus: "M5 12h14",
} as const;

function Icon({ name }: { name: keyof typeof PATHS }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="22"
      height="22"
      fill={name === "play" ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={PATHS[name]} />
    </svg>
  );
}
