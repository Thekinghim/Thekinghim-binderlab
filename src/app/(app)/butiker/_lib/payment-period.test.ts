import { describe, expect, it } from "vitest";

import { paidThroughOf, paymentPrefill } from "./payment-period";

describe("förvald period i Registrera betalning", () => {
  const paidThrough = paidThroughOf([
    { storeId: "a", periodEnd: "2026-11-14" },
    { storeId: "a", periodEnd: "2026-12-14" },
    { storeId: "b", periodEnd: "2026-12-13" },
  ]);

  it("senaste slutdagen per butik", () => {
    expect(paidThrough).toEqual({ a: "2026-12-14", b: "2026-12-13" });
  });

  it("dagen efter senaste betalningen → den 13:e, t.o.m. i går", () => {
    // I dag 14 jan.: butik a betalades t.o.m. 14 dec. (gamla sättet).
    expect(paymentPrefill(paidThrough, "a", "2027-01-14")).toEqual({
      from: "2026-12-15",
      to: "2027-01-13",
    });
    expect(paymentPrefill(paidThrough, "b", "2027-01-15")).toEqual({
      from: "2026-12-14",
      to: "2027-01-13",
    });
  });

  it("ingen betalning än: den senaste hela perioden; allt betalt: tomt", () => {
    expect(paymentPrefill(paidThrough, "c", "2026-12-15")).toEqual({
      from: "2026-11-14",
      to: "2026-12-13",
    });
    expect(paymentPrefill(paidThrough, "a", "2026-12-15")).toEqual({ from: "", to: "" });
  });
});
