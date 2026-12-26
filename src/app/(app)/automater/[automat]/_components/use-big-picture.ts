import { useEffect, useRef, useState, type RefObject } from "react";

import { NO_ZOOM, toPicture, zoomAt, type Point, type Zoom } from "./camera-zoom";

const HIDE_UI_MS = 4_000;
const TAP_PX = 10;
const TAP_MS = 350;

/** Håller telefonens skärm tänd medan bilden spelar. */
export function useAwake(on: boolean) {
  useEffect(() => {
    if (!on || !("wakeLock" in navigator)) return;
    let lock: WakeLockSentinel | null = null;
    let done = false;
    navigator.wakeLock.request("screen").then(
      (l) => {
        if (done) void l.release();
        else lock = l;
      },
      () => undefined, // Strömsparläge: skärmen släcks som vanligt.
    );
    return () => {
      done = true;
      void lock?.release();
    };
  }, [on]);
}

/**
 * Storskärm och zoom. Riktig helskärm där den finns (dator, Android). iPhone har bara helskärm
 * för videofiler: där läggs rutan överst i sidan (popover) så att den täcker allt. Tryck på
 * bilden öppnar; i storskärm visar och gömmer ett tryck knapparna, två tryck zoomar och två
 * fingrar nyper.
 */
export function useBigPicture(
  box: RefObject<HTMLDivElement | null>,
  canvas: RefObject<HTMLCanvasElement | null>,
  big: boolean,
  setBig: (big: boolean) => void,
) {
  const zoom = useRef<Zoom>(NO_ZOOM);
  const [shown, setShown] = useState<Zoom>(NO_ZOOM);
  const fingers = useRef(new Map<number, Point>());
  const press = useRef<{ at: Point; time: number; moved: boolean } | null>(null);
  const lastTap = useRef<{ at: Point; time: number } | null>(null);

  const apply = (next: Zoom) => {
    zoom.current = next;
    setShown(next);
  };
  const size = () => ({
    width: canvas.current?.clientWidth ?? 0,
    height: canvas.current?.clientHeight ?? 0,
  });
  /** Punkten räknad från bildens mitt, i bildens riktning. */
  const point = (e: { clientX: number; clientY: number }): Point => {
    const r = box.current!.getBoundingClientRect();
    return toPicture(
      { x: e.clientX - r.left - r.width / 2, y: e.clientY - r.top - r.height / 2 },
      matchMedia("(orientation: portrait)").matches,
    );
  };

  useEffect(() => {
    const el = box.current;
    if (!big || !el) return;
    let native = false;
    let gone = false;
    const cover = () => {
      if (gone) return;
      if (typeof el.showPopover === "function") {
        el.setAttribute("popover", "manual");
        el.showPopover();
      }
    };
    if (document.fullscreenEnabled && el.requestFullscreen) {
      el.requestFullscreen({ navigationUI: "hide" }).then(() => {
        native = true;
        if (gone) void document.exitFullscreen().catch(() => undefined);
      }, cover);
    } else cover();

    const { overflow } = document.documentElement.style;
    document.documentElement.style.overflow = "hidden";
    const left = () => {
      if (native && !document.fullscreenElement) setBig(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") setBig(false);
    };
    // Rutan byter mått när telefonen vrids: börja om från hela bilden.
    const turned = () => apply(NO_ZOOM);
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const p = point(e);
      apply(zoomAt(zoom.current, Math.exp(-e.deltaY / 400), p, p, size()));
    };
    // Knapparna göms när ingen rör skärmen.
    let hide: ReturnType<typeof setTimeout>;
    const awake = () => {
      clearTimeout(hide);
      hide = setTimeout(() => el.setAttribute("data-calm", ""), HIDE_UI_MS);
    };
    const mouse = (e: PointerEvent) => {
      if (e.pointerType === "mouse") el.removeAttribute("data-calm");
      awake();
    };
    const focus = () => {
      el.removeAttribute("data-calm");
      awake();
    };
    awake();
    const turn = matchMedia("(orientation: portrait)");
    turn.addEventListener("change", turned);
    document.addEventListener("fullscreenchange", left);
    document.addEventListener("keydown", key);
    el.addEventListener("wheel", wheel, { passive: false });
    el.addEventListener("pointermove", mouse);
    el.addEventListener("pointerup", awake);
    el.addEventListener("focusin", focus);
    return () => {
      gone = true;
      clearTimeout(hide);
      turn.removeEventListener("change", turned);
      document.removeEventListener("fullscreenchange", left);
      document.removeEventListener("keydown", key);
      el.removeEventListener("wheel", wheel);
      el.removeEventListener("pointermove", mouse);
      el.removeEventListener("pointerup", awake);
      el.removeEventListener("focusin", focus);
      el.removeAttribute("data-calm");
      document.documentElement.style.overflow = overflow;
      if (document.fullscreenElement === el) {
        void document.exitFullscreen().catch(() => undefined);
      }
      if (el.hasAttribute("popover")) {
        el.hidePopover();
        el.removeAttribute("popover");
      }
      zoom.current = NO_ZOOM;
      setShown(NO_ZOOM);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- hjälparna läser bara refs
  }, [big]);

  const onUi = (e: React.PointerEvent) => (e.target as Element).closest("button") !== null;

  const handlers = {
    onPointerDown: (e: React.PointerEvent) => {
      if (onUi(e) || e.button !== 0) return;
      press.current = {
        at: { x: e.clientX, y: e.clientY },
        time: e.timeStamp,
        moved: fingers.current.size > 0,
      };
      if (!big) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      fingers.current.set(e.pointerId, point(e));
    },
    onPointerMove: (e: React.PointerEvent) => {
      const p = press.current;
      if (p && Math.hypot(e.clientX - p.at.x, e.clientY - p.at.y) > TAP_PX) p.moved = true;
      const before = fingers.current.get(e.pointerId);
      if (!before) return;
      const now = point(e);
      const other = [...fingers.current].find(([id]) => id !== e.pointerId)?.[1];
      fingers.current.set(e.pointerId, now);
      if (!other) {
        apply(zoomAt(zoom.current, 1, before, now, size()));
        return;
      }
      const middle = (a: Point) => ({ x: (a.x + other.x) / 2, y: (a.y + other.y) / 2 });
      const apart = (a: Point) => Math.max(1, Math.hypot(a.x - other.x, a.y - other.y));
      apply(zoomAt(zoom.current, apart(now) / apart(before), middle(before), middle(now), size()));
    },
    onPointerUp: (e: React.PointerEvent) => {
      fingers.current.delete(e.pointerId);
      const p = press.current;
      press.current = null;
      if (!p || p.moved || e.timeStamp - p.time > TAP_MS) return;
      if (!big) {
        if (box.current?.dataset.state === "live") setBig(true);
        return;
      }
      box.current?.toggleAttribute("data-calm");
      const last = lastTap.current;
      const twice =
        last !== null &&
        e.timeStamp - last.time < TAP_MS &&
        Math.hypot(last.at.x - p.at.x, last.at.y - p.at.y) < 40;
      lastTap.current = twice ? null : { at: p.at, time: e.timeStamp };
      if (!twice) return;
      const at = point(e);
      apply(zoom.current.scale > 1 ? NO_ZOOM : zoomAt(zoom.current, 2.5, at, at, size()));
    },
    onPointerCancel: (e: React.PointerEvent) => {
      fingers.current.delete(e.pointerId);
      press.current = null;
    },
  };

  const middle = { x: 0, y: 0 };
  return {
    zoom: shown.scale,
    transform:
      shown.scale === 1 ? undefined : `translate(${shown.x}px, ${shown.y}px) scale(${shown.scale})`,
    handlers,
    step: (factor: number) => apply(zoomAt(zoom.current, factor, middle, middle, size())),
  };
}
