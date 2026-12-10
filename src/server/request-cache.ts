/**
 * "En gång per förfrågan" även i route handlers.
 *
 * React `cache` minns bara under en React-rendering (sidor, layouter, serverkomponenter). I
 * en route handler (route.ts) minns den ingenting: varje anrop läser på nytt. Det gör att en
 * laddare som läser kakor eller headers (getSessionUser, loadViewer, loadContext …) kan köras
 * en gång till inne i `unstable_cache` (cachedViewState), där Next inte tillåter kakor: då
 * kastas "cookies() can't be read inside unstable_cache()" och läsningen faller.
 *
 * `cache` här är React `cache` som vanligt, men inne i `runInRequestScope` (route handlers)
 * minns den i stället i förfrågans eget minne (AsyncLocalStorage): per funktion och argument,
 * bara under den förfrågan, aldrig mellan förfrågningar. Argumenten jämförs som i React:
 * primitiva värden på värdet, objekt på identiteten.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { cache as reactCache } from "react";

/** Ett minne per funktion: argumentnyckel → värdet (ett löfte sparas som löftet, även avvisat). */
type Scope = Map<unknown, Map<string, unknown>>;

const scope = new AsyncLocalStorage<Scope>();

let nextObjectId = 0;
const objectIds = new WeakMap<object, number>();

function argKey(arg: unknown): string {
  if ((typeof arg === "object" && arg !== null) || typeof arg === "function") {
    let id = objectIds.get(arg);
    if (id === undefined) objectIds.set(arg, (id = ++nextObjectId));
    return `o${id}`;
  }
  if (typeof arg === "string") return `s${arg}`;
  return `${typeof arg}:${String(arg)}`;
}

/** Som React `cache`, och dessutom per förfrågan i route handlers (runInRequestScope). */
export function cache<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const viaReact = reactCache(fn);
  return (...args: A): R => {
    const store = scope.getStore();
    if (!store) return viaReact(...args);
    let memo = store.get(fn);
    if (!memo) store.set(fn, (memo = new Map()));
    const key = args.map(argKey).join("\u0000");
    if (memo.has(key)) return memo.get(key) as R;
    const value = fn(...args);
    memo.set(key, value);
    return value;
  };
}

/** Kör `fn` med ett eget förfrågningsminne (för route handlers). */
export function runInRequestScope<T>(fn: () => T): T {
  return scope.run(new Map(), fn);
}

/** Körs inne i ett förfrågningsminne (runInRequestScope)? */
export function inRequestScope(): boolean {
  return scope.getStore() !== undefined;
}
