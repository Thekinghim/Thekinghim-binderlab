import { describe, expect, it } from "vitest";

import type { KioskSlotView } from "@/server/kiosk/load";

import {
  changedRows,
  draftProblem,
  initialDraft,
  isEmptySlot,
  oreToKrText,
  parseKr,
  pendingText,
  slotState,
} from "./slots-model";
import { configStatusText } from "./status-card";
import { stockCommandProblem } from "@/server/kiosk/commands-model";

const view = (over: Partial<KioskSlotView> = {}): KioskSlotView => ({
  id: "s1",
  code: "A1",
  motorAddr: 1,
  motorSlot: 0,
  titleId: "t1",
  titleName: "Testtitel",
  displayName: null,
  priceOre: 6900,
  capacity: 8,
  hidden: false,
  stopped: false,
  stoppedReason: null,
  quantity: 4,
  quantityAt: null,
  countStatus: "raknat",
  pendingCommands: 0,
  pendingChanges: [],
  ...over,
});

describe("kronor ↔ öre", () => {
  it("parseKr", () => {
    expect(parseKr("69")).toBe(6900);
    expect(parseKr("69,5")).toBe(6950);
    expect(parseKr(" 1 069,05 ")).toBe(106905);
    expect(parseKr("")).toBeNull();
    expect(parseKr("abc")).toBeNaN();
    expect(parseKr("-5")).toBeNaN();
  });
  it("oreToKrText", () => {
    expect(oreToKrText(6900)).toBe("69");
    expect(oreToKrText(6950)).toBe("69,50");
    expect(oreToKrText(null)).toBe("");
  });
});

describe("utkastet", () => {
  it("inget ändrat ger inga rader", () => {
    const s = view();
    expect(changedRows([s], { s1: initialDraft(s) }, true)).toEqual([]);
  });

  it("priset skickas bara när det ändrats", () => {
    const s = view();
    const rows = changedRows([s], { s1: { ...initialDraft(s), capacity: "10" } }, true);
    expect(rows).toEqual([
      { slotId: "s1", titleId: "t1", displayName: null, capacity: 10, hidden: false },
    ]);
    const priced = changedRows([s], { s1: { ...initialDraft(s), price: "79" } }, true);
    expect(priced[0]?.priceOre).toBe(7900);
  });

  it("utan kronor skickas aldrig något pris", () => {
    const s = view({ priceOre: undefined });
    const rows = changedRows([s], { s1: { ...initialDraft(s), price: "1", hidden: true } }, false);
    expect(rows[0]).not.toHaveProperty("priceOre");
  });

  it("draftProblem", () => {
    const d = initialDraft(view());
    expect(draftProblem(d, true)).toBeNull();
    expect(draftProblem({ ...d, price: "6x" }, true)).toMatch(/kronor/);
    expect(draftProblem({ ...d, capacity: "0" }, true)).toMatch(/minst 1/);
    expect(draftProblem({ ...d, capacity: "1000" }, true)).toMatch(/1–999/);
  });
});

describe("slotState", () => {
  it("stopp före dold före tom", () => {
    expect(slotState(view({ stopped: true, hidden: true, quantity: 0 }))).toBe("stoppad");
    expect(slotState(view({ hidden: true, quantity: 0 }))).toBe("dold");
    expect(slotState(view({ quantity: 0 }))).toBe("tom");
    expect(slotState(view({ priceOre: 0 }))).toBe("ej_till_salu");
    expect(slotState(view())).toBe("i_forsaljning");
  });
});

describe("stockCommandProblem", () => {
  it("samma regler som servern", () => {
    expect(stockCommandProblem("refill", 3, 2)).toBeNull();
    expect(stockCommandProblem("refill", 0, 2)).toMatch(/minst 1/);
    expect(stockCommandProblem("refill", 3, null)).toMatch(/inventering/);
    expect(stockCommandProblem("waste", 3, 2)).toMatch(/större/);
    expect(stockCommandProblem("count", 0, null)).toBeNull();
  });
});

describe("configStatusText", () => {
  const fmt = (iso: string) => iso.slice(11, 16);
  const cfg = {
    revision: 7,
    publishedAt: "2026-12-01T14:02:00Z",
    ackedAt: null,
    ackStatus: null,
  } as const;
  it("väntar, bekräftad och avvisad", () => {
    expect(configStatusText(cfg, null, fmt)).toEqual({
      text: "Version 7 skickad 14:02 · väntar på automaten",
      waiting: true,
    });
    expect(
      configStatusText({ ...cfg, ackedAt: "2026-12-01T14:03:00Z", ackStatus: "applied" }, null, fmt)
        .text,
    ).toBe("Version 7 skickad 14:02 · bekräftad 14:03");
    expect(
      configStatusText(
        { ...cfg, ackedAt: "2026-12-01T14:03:00Z", ackStatus: "rejected" },
        null,
        fmt,
      ).text,
    ).toMatch(/avvisade/);
  });
  it("en senare kvittens täcker äldre versioner", () => {
    const device = { appliedRevision: 8 } as Parameters<typeof configStatusText>[1];
    expect(configStatusText(cfg, device, fmt).waiting).toBe(false);
  });
});

describe("tomt fack och väntande ändringar", () => {
  it("ett fack utan titel och pris är tomt och visar inget 0-pris", () => {
    const s = view({ titleId: null, titleName: null, displayName: "Tomt fack", priceOre: 0 });
    expect(initialDraft(s).price).toBe("");
    expect(isEmptySlot(s, initialDraft(s))).toBe(true);
    expect(isEmptySlot(s, { ...initialDraft(s), titleId: "t1" })).toBe(false);
    expect(isEmptySlot(view(), initialDraft(view()))).toBe(false);
    expect(
      isEmptySlot(view({ titleId: null, displayName: "Eget", priceOre: 1200 }), {
        titleId: "",
        price: "12",
      }),
    ).toBe(false);
  });

  it("säger vad som väntar på automaten", () => {
    expect(pendingText([])).toBeNull();
    expect(pendingText(["pris", "stopp"])).toBe("Väntar på automaten: nytt pris, stopp");
    expect(pendingText(["bild"])).toBe("Väntar på automaten: ny bild");
  });
});
