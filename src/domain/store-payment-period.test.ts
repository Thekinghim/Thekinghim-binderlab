import { describe, expect, it } from "vitest";

import {
  currentStorePaymentPeriod,
  earliestPaidThrough,
  latestPaidEnd,
  nextStorePaymentPeriod,
  STORE_PAYMENT_PERIOD_START_DAY,
  storePaymentPeriodEnd,
} from "./store-payment-period";

describe("betalperioden till butikerna: 14:e–13:e", () => {
  it("börjar den 14:e", () => {
    expect(STORE_PAYMENT_PERIOD_START_DAY).toBe(14);
  });

  it("slutar på den första 13:e på eller efter starten", () => {
    expect(storePaymentPeriodEnd("2026-12-14")).toBe("2027-01-13");
    expect(storePaymentPeriodEnd("2026-12-15")).toBe("2027-01-13");
    expect(storePaymentPeriodEnd("2026-12-31")).toBe("2027-01-13");
    expect(storePaymentPeriodEnd("2027-01-01")).toBe("2027-01-13");
    expect(storePaymentPeriodEnd("2027-01-13")).toBe("2027-01-13");
    expect(storePaymentPeriodEnd("2027-01-14")).toBe("2027-02-13");
  });

  it("nästa period börjar dagen efter den senast betalda", () => {
    // Gamla sättet (14:e–14:e): en kortare period en gång, sedan 14:e–13:e.
    expect(nextStorePaymentPeriod("2026-12-14", "2027-01-14")).toEqual({
      start: "2026-12-15",
      end: "2027-01-13",
    });
    expect(nextStorePaymentPeriod("2027-01-13", "2027-02-20")).toEqual({
      start: "2027-01-14",
      end: "2027-02-13",
    });
    // Över årsskiftet och februari.
    expect(nextStorePaymentPeriod("2027-02-13", "2027-03-14")).toEqual({
      start: "2027-02-14",
      end: "2027-03-13",
    });
  });

  it("slutar aldrig efter i går", () => {
    // I dag 15 dec.: 14 dec. är slut, 15 dec. inte.
    expect(nextStorePaymentPeriod("2026-11-30", "2026-12-14")).toEqual({
      start: "2026-12-01",
      end: "2026-12-13",
    });
    expect(nextStorePaymentPeriod("2026-12-13", "2026-12-20")).toEqual({
      start: "2026-12-14",
      end: "2026-12-20",
    });
    // Betalt t.o.m. i går eller senare: inget att betala än.
    expect(nextStorePaymentPeriod("2026-12-14", "2026-12-14")).toBeNull();
    expect(nextStorePaymentPeriod("2026-12-20", "2026-12-14")).toBeNull();
  });

  it("utan betalning: den senaste hela perioden som är slut senast i går", () => {
    expect(nextStorePaymentPeriod(null, "2026-12-14")).toEqual({
      start: "2026-11-14",
      end: "2026-12-13",
    });
    expect(currentStorePaymentPeriod("2026-12-13")).toEqual({
      start: "2026-11-14",
      end: "2026-12-13",
    });
    expect(currentStorePaymentPeriod("2026-12-12")).toEqual({
      start: "2026-10-14",
      end: "2026-11-13",
    });
    expect(currentStorePaymentPeriod("2027-01-20")).toEqual({
      start: "2026-12-14",
      end: "2027-01-13",
    });
    expect(currentStorePaymentPeriod("2027-01-05")).toEqual({
      start: "2026-11-14",
      end: "2026-12-13",
    });
  });

  it("senaste slutdagen bland betalningarna", () => {
    expect(latestPaidEnd([])).toBeNull();
    expect(
      latestPaidEnd([
        { periodEnd: "2026-11-14" },
        { periodEnd: "2026-12-14" },
        { periodEnd: "2026-10-14" },
      ]),
    ).toBe("2026-12-14");
  });

  it("flera butiker: den butik som är betald kortast tid avgör", () => {
    const payments = [
      { storeId: "a", periodEnd: "2026-11-14" },
      { storeId: "a", periodEnd: "2026-12-13" },
      { storeId: "b", periodEnd: "2026-11-13" },
      { storeId: "c", periodEnd: "2026-10-13" },
    ];
    expect(earliestPaidThrough(payments, ["a", "b"])).toBe("2026-11-13");
    // Butik utan betalning räknas inte.
    expect(earliestPaidThrough(payments, ["a", "x"])).toBe("2026-12-13");
    expect(earliestPaidThrough(payments, ["x"])).toBeNull();
    expect(earliestPaidThrough([], ["a"])).toBeNull();
  });
});
