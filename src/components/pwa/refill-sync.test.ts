import { describe, expect, it } from "vitest";

import type { QueuedRefill } from "./refill-queue";
import {
  classifyThrown,
  distribute,
  dueNow,
  requeued,
  retryDelayMs,
  sessionGone,
} from "./refill-sync";

const item = (clientId: string, extra: Partial<QueuedRefill> = {}): QueuedRefill => ({
  clientId,
  scope: "org/user",
  machineId: "m1",
  titleId: "t1",
  quantity: 3,
  fromWarehouse: true,
  occurredAt: "2026-12-06T10:00:00.000Z",
  status: "queued",
  attempts: 0,
  ...extra,
});

describe("distribute", () => {
  it("tidsgräns i databasen: ligger kvar i kön och väntar, blir aldrig avvisad", () => {
    const out = distribute(
      [item("a"), item("b"), item("c")],
      [
        { clientId: "a", status: "saved" },
        { clientId: "b", status: "retry", error: "Kunde inte sparas just nu." },
        { clientId: "c", status: "rejected", error: "Bara 2 pack i lagret." },
      ],
      1_000,
    );
    expect(out.done).toEqual(["a"]);
    expect(out.saved.map((s) => s.clientId)).toEqual(["a"]);
    expect(out.retry).toEqual([
      expect.objectContaining({
        clientId: "b",
        status: "queued",
        attempts: 1,
        retryAt: 1_000 + retryDelayMs(1),
      }),
    ]);
    expect(out.rejected).toEqual([
      expect.objectContaining({
        clientId: "c",
        status: "rejected",
        error: "Bara 2 pack i lagret.",
      }),
    ]);
  });

  it("dubbletten (svaret försvann förra gången) är klar men räknas inte som ny", () => {
    const out = distribute([item("a")], [{ clientId: "a", status: "duplicate" }], 0);
    expect(out.done).toEqual(["a"]);
    expect(out.saved).toEqual([]);
  });
});

describe("väntan och Försök igen", () => {
  it("väntan växer och stannar på 5 minuter", () => {
    expect(retryDelayMs(1)).toBe(15_000);
    expect(retryDelayMs(2)).toBe(30_000);
    expect(retryDelayMs(99)).toBe(300_000);
  });

  it("en påfyllning som väntar skickas inte förrän tiden gått", () => {
    expect(dueNow(item("a", { retryAt: 2_000 }), 1_000)).toBe(false);
    expect(dueNow(item("a", { retryAt: 2_000 }), 2_000)).toBe(true);
    expect(dueNow(item("a", { status: "rejected" }), 2_000)).toBe(false);
  });

  it("Försök igen lägger tillbaka en avvisad påfyllning i kön, med samma id", () => {
    const back = requeued(item("a", { status: "rejected", error: "x", retryAt: 9 }));
    expect(back).toEqual(item("a"));
  });
});

describe("classifyThrown", () => {
  it("inget nät: TypeError från fetch eller navigator.onLine false", () => {
    expect(classifyThrown(new TypeError("Failed to fetch"), true)).toBe("offline");
    expect(classifyThrown(new Error("x"), false)).toBe("offline");
  });

  it("servern svarade fel (utgången inloggning, 504): inte 'Inget nät'", () => {
    expect(
      classifyThrown(new Error("An unexpected response was received from the server."), true),
    ).toBe("server");
  });
});

describe("sessionGone (inloggningen har gått ut bakom proxyn)", () => {
  it("omdirigering till inloggningen: utloggad", async () => {
    const fetchImpl = async () => ({ type: "opaqueredirect", status: 0 }) as Response;
    expect(await sessionGone(fetchImpl)).toBe(true);
  });

  it("inloggad (405 från en sida som bara tar POST) eller inget nät: inte utloggad", async () => {
    expect(await sessionGone(async () => ({ type: "basic", status: 405 }) as Response)).toBe(false);
    expect(
      await sessionGone(async () => {
        throw new TypeError("Failed to fetch");
      }),
    ).toBe(false);
  });
});
