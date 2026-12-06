"use client";

/**
 * Kön för påfyllningar som en hook (Fyll på): sparar i webbläsarens IndexedDB först och
 * skickar sedan med syncRefills. Utan nät ligger allt kvar och skickas när nätet kommer
 * tillbaka (händelsen "online" och var 30:e sekund). Servern sparar varje klient-id en gång
 * (register_refill_once), så ett omförsök blir aldrig dubbelt. Samma kö som
 * /drift/pafyllning (samma scope).
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

import {
  pushRefillsToAwish,
  syncRefills,
  type AwishPushStatus,
  type RefillSyncResult,
} from "@/app/(app)/drift/actions";

import {
  listQueue,
  putQueued,
  queueAvailable,
  removeQueued,
  type QueuedRefill,
} from "./refill-queue";
import { classifyThrown, distribute, dueNow, requeued, sessionGone } from "./refill-sync";

function noopSubscribe(): () => void {
  return () => {};
}

function subscribeOnline(onChange: () => void): () => void {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
}

export interface SyncOutcome {
  /** Påfyllningar som sparades nu. */
  readonly saved: QueuedRefill[];
  readonly rejected: RefillSyncResult[];
  /** Tillfälligt fel: ligger kvar i kön och skickas igen själv. */
  readonly retry: QueuedRefill[];
  /** Sant om inget kunde skickas (ingen uppkoppling). */
  readonly offline: boolean;
  /** Inloggningen har gått ut: inget skickades, kön ligger kvar ("Logga in igen"). */
  readonly auth: boolean;
  /** Servern svarade fel (tidsgräns, 5xx): kön ligger kvar och skickas igen. */
  readonly serverError: boolean;
  /** Automaterna vars antal ska till Awish (pushAwish). */
  readonly awishMachineIds: string[];
  /** Beskedet om Awish (bara i bakgrunden, där sändningen görs direkt). */
  readonly awish?: AwishPushStatus;
}

const NOTHING: SyncOutcome = {
  saved: [],
  rejected: [],
  retry: [],
  offline: false,
  auth: false,
  serverError: false,
  awishMachineIds: [],
};

function onLineNow(): boolean | undefined {
  return typeof navigator === "undefined" ? undefined : navigator.onLine;
}

export function useRefillQueue(
  scope: string,
  options: {
    /** Kön skickades i bakgrunden. `awish`: beskedet om sändningen till Awish, om någon. */
    onBackgroundSaved?: (saved: QueuedRefill[], awish?: AwishPushStatus) => void;
  } = {},
) {
  const online = useSyncExternalStore(
    subscribeOnline,
    () => navigator.onLine,
    () => true,
  );
  const persistent = useSyncExternalStore(noopSubscribe, queueAvailable, () => true);
  const [queue, setQueue] = useState<QueuedRefill[]>([]);
  const [syncing, setSyncing] = useState(false);
  const [lostConnection, setLostConnection] = useState(false);
  /** Inloggningen har gått ut: "Logga in igen för att skicka N påfyllningar". */
  const [needsLogin, setNeedsLogin] = useState(false);
  /** Synken som körs nu: ett nytt anrop kedjas på den i stället för att hoppas över. */
  const running = useRef<Promise<SyncOutcome> | null>(null);
  const onSaved = useRef(options.onBackgroundSaved);
  useEffect(() => {
    onSaved.current = options.onBackgroundSaved;
  });

  const reload = useCallback(async () => {
    try {
      setQueue(await listQueue(scope));
    } catch {
      setQueue([]);
    }
  }, [scope]);

  /** Kastar bara när anropet inte nådde servern eller servern svarade fel. */
  const send = useCallback(
    async (items: QueuedRefill[]): Promise<SyncOutcome> => {
      const res = await syncRefills(
        items.map((q) => ({
          clientId: q.clientId,
          machineId: q.machineId,
          titleId: q.titleId,
          quantity: q.quantity,
          fromWarehouse: q.fromWarehouse,
          ...(q.fromWarehouse && q.fromLocationId ? { fromLocationId: q.fromLocationId } : {}),
          occurredAt: q.occurredAt,
          ...(q.note ? { note: q.note } : {}),
        })),
      );
      if (res.reason === "auth") {
        setNeedsLogin(true);
        return { ...NOTHING, auth: true };
      }
      setNeedsLogin(false);
      const out = distribute(items, res.results, Date.now());
      if (persistent) {
        for (const id of out.done) await removeQueued(id);
        for (const item of [...out.rejected, ...out.retry]) await putQueued(item);
      }
      return {
        ...NOTHING,
        saved: out.saved,
        rejected: out.rejectedResults,
        retry: out.retry,
        awishMachineIds: res.awishMachineIds,
      };
    },
    [persistent],
  );

  /** Skickar en omgång; ett kastat fel blir offline eller serverfel (kön ligger kvar). */
  const attempt = useCallback(
    async (items: QueuedRefill[]): Promise<SyncOutcome> => {
      try {
        const out = await send(items);
        setLostConnection(false);
        return out;
      } catch (error) {
        if (classifyThrown(error, onLineNow()) === "offline") {
          // Nätet försvann under anropet: allt ligger kvar i kön och skickas igen.
          setLostConnection(true);
          return { ...NOTHING, offline: true };
        }
        // Servern svarade fel. Har inloggningen gått ut (proxyn omdirigerar till inloggningen)
        // är det "Logga in igen", inte "Inget nät".
        if (await sessionGone()) {
          setNeedsLogin(true);
          return { ...NOTHING, auth: true };
        }
        return { ...NOTHING, serverError: true };
      }
    },
    [send],
  );

  /**
   * Skickar allt som väntar i kön. Körs redan en synk kedjas den här på den (den som körs
   * tog inte med påfyllningar som lagts till sedan), så att inget hoppas över.
   */
  const sync = useCallback(
    async (options: { all?: boolean } = {}): Promise<SyncOutcome> => {
      if (!persistent) return NOTHING;
      const prev = running.current;
      const run = (async () => {
        if (prev) await prev.catch(() => NOTHING);
        if (onLineNow() === false) return { ...NOTHING, offline: true };
        const now = Date.now();
        const pending = (await listQueue(scope)).filter((q) =>
          options.all ? q.status === "queued" : dueNow(q, now),
        );
        if (pending.length === 0) return NOTHING;
        setSyncing(true);
        try {
          return await attempt(pending);
        } finally {
          setSyncing(false);
          await reload();
        }
      })();
      running.current = run;
      try {
        return await run;
      } finally {
        if (running.current === run) running.current = null;
      }
    },
    [attempt, persistent, reload, scope],
  );

  /**
   * Lägger påfyllningar i kön och skickar dem direkt om det går. Utan IndexedDB skickas de
   * direkt; anroparen behåller då påfyllningarna (samma klient-id) till ett säkert svar.
   */
  const enqueue = useCallback(
    async (items: QueuedRefill[]): Promise<SyncOutcome> => {
      if (!persistent) return attempt(items);
      for (const item of items) await putQueued(item);
      await reload();
      if (onLineNow() === false) return { ...NOTHING, offline: true };
      return sync({ all: false });
    },
    [attempt, persistent, reload, sync],
  );

  /**
   * Andra steget: automaternas antal till Awish. Kastar aldrig; utan svar står automaterna
   * kvar som väntande och det automatiska försöket tar dem.
   */
  const pushAwish = useCallback(
    async (machineIds: readonly string[]): Promise<AwishPushStatus | undefined | "unreached"> => {
      if (machineIds.length === 0) return undefined;
      try {
        const res = await pushRefillsToAwish([...new Set(machineIds)]);
        if (!res.ok) {
          if (res.reason === "auth") setNeedsLogin(true);
          return "unreached";
        }
        return res.awish;
      } catch (error) {
        if (classifyThrown(error, onLineNow()) === "server" && (await sessionGone())) {
          setNeedsLogin(true);
        }
        return "unreached";
      }
    },
    [],
  );

  const remove = useCallback(
    async (clientId: string) => {
      await removeQueued(clientId);
      await reload();
    },
    [reload],
  );

  /** "Försök igen" på en avvisad påfyllning: tillbaka i kön (samma id) och skicka. */
  const retry = useCallback(
    async (clientId: string): Promise<SyncOutcome> => {
      const item = (await listQueue(scope)).find((q) => q.clientId === clientId);
      if (!item) return NOTHING;
      await putQueued(requeued(item));
      await reload();
      return sync({ all: false });
    },
    [reload, scope, sync],
  );

  useEffect(() => {
    const background = async () => {
      const out = await sync();
      if (out.saved.length === 0) return;
      // Beskedet om Awish följer med: en sändning som inte gick fram ska synas även när
      // påfyllningen låg i kön utan nät och skickades i bakgrunden.
      const awish = await pushAwish(out.awishMachineIds);
      onSaved.current?.(out.saved, awish === "unreached" ? undefined : awish);
    };
    const first = window.setTimeout(() => void reload().then(background), 0);
    const back = () => {
      setLostConnection(false);
      void background();
    };
    window.addEventListener("online", back);
    // Var 30:e sekund (påfyllningar som väntar efter ett tillfälligt fel skickas när tiden gått).
    const timer = window.setInterval(() => void background(), 30_000);
    return () => {
      window.clearTimeout(first);
      window.removeEventListener("online", back);
      window.clearInterval(timer);
    };
  }, [pushAwish, reload, sync]);

  return {
    queue,
    online: online && !lostConnection,
    persistent,
    syncing,
    /** Inloggningen har gått ut: påfyllningar i kön väntar på en ny inloggning. */
    needsLogin,
    enqueue,
    sync,
    pushAwish,
    retry,
    remove,
    reload,
  };
}
