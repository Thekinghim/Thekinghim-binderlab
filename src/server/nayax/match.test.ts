import { describe, expect, it } from "vitest";

import { matchNayax, suggestNayaxMachine, titleByPrice, type MatchTxn } from "./match";

const t = (iso: string) => new Date(`2026-12-04T${iso}Z`);
const txn = (
  key: string,
  at: string,
  amountOre = 7900,
  titleId: string | null = null,
): MatchTxn => ({
  key,
  machineId: "m1",
  paidAt: t(at),
  amountOre,
  titleId,
});

describe("matchNayax", () => {
  it("Awishs order inom 3 min med samma belopp: matchad, en mot en, närmast först", () => {
    const d = matchNayax(
      [txn("a", "14:00:00"), txn("b", "14:00:40")],
      [
        { id: "o1", machineId: "m1", orderedAt: t("14:00:30"), amountOre: 7900 },
        { id: "o2", machineId: "m1", orderedAt: t("14:02:50"), amountOre: 7900 },
      ],
      [],
    );
    expect(d.get("b")).toEqual({ kind: "awish", orderId: "o1" });
    expect(d.get("a")).toEqual({ kind: "awish", orderId: "o2" });
  });

  it("annat belopp, annan automat eller mer än 3 min: inte Awishs order", () => {
    const d = matchNayax(
      [txn("a", "14:00:00"), txn("b", "15:00:00"), txn("c", "16:00:00")],
      [
        { id: "o1", machineId: "m1", orderedAt: t("14:00:10"), amountOre: 8900 },
        { id: "o2", machineId: "m2", orderedAt: t("15:00:10"), amountOre: 7900 },
        { id: "o3", machineId: "m1", orderedAt: t("16:03:01"), amountOre: 7900 },
      ],
      [],
    );
    expect([...d.values()].every((x) => x.kind === "create")).toBe(true);
  });

  it("preliminär order från saldot i fönstret: samma belopp, eller samma titel", () => {
    const gaps = [
      {
        id: "g1",
        machineId: "m1",
        titleId: "T1",
        from: t("14:00:00"),
        at: t("14:05:00"),
        amountOre: 7900,
      },
      {
        id: "g2",
        machineId: "m1",
        titleId: "T2",
        from: t("14:00:00"),
        at: t("14:05:00"),
        amountOre: 12900,
      },
    ];
    const d = matchNayax(
      [txn("a", "14:02:00"), txn("b", "14:03:00", 9900, "T2"), txn("c", "14:04:00")],
      [],
      gaps,
    );
    // Två köp med samma belopp och en preliminär order: det närmast läsningen ersätter den.
    expect(d.get("c")).toEqual({ kind: "gap", gapId: "g1", titleId: "T1" });
    expect(d.get("b")).toEqual({ kind: "gap", gapId: "g2", titleId: "T2" });
    // Ingen preliminär kvar: ett nytt köp.
    expect(d.get("a")).toEqual({ kind: "create" });
  });

  it("utanför fönstret [från − 10 min, läsningen + 10 min] eller en annan känd titel: inget", () => {
    const gaps = [
      {
        id: "g1",
        machineId: "m1",
        titleId: "T1",
        from: t("14:00:00"),
        at: t("14:05:00"),
        amountOre: 7900,
      },
    ];
    const d = matchNayax(
      [txn("a", "13:49:59"), txn("b", "14:15:01"), txn("c", "14:03:00", 7900, "T9")],
      [],
      gaps,
    );
    expect([...d.values()].every((x) => x.kind === "create")).toBe(true);
  });

  it("Awish går före saldot", () => {
    const d = matchNayax(
      [txn("a", "14:02:00")],
      [{ id: "o1", machineId: "m1", orderedAt: t("14:02:20"), amountOre: 7900 }],
      [
        {
          id: "g1",
          machineId: "m1",
          titleId: "T1",
          from: t("14:00:00"),
          at: t("14:05:00"),
          amountOre: 7900,
        },
      ],
    );
    expect(d.get("a")).toEqual({ kind: "awish", orderId: "o1" });
  });
});

describe("titeln från priset", () => {
  it("bara när exakt en titel har priset", () => {
    const prices = [
      { titleId: "T1", priceOre: 7900 },
      { titleId: "T2", priceOre: 8900 },
      { titleId: "T3", priceOre: 8900 },
    ];
    expect(titleByPrice(7900, prices)).toBe("T1");
    expect(titleByPrice(8900, prices)).toBeNull();
    expect(titleByPrice(9900, prices)).toBeNull();
  });
});

describe("automaten", () => {
  const machines = [
    { id: "a", code: "BL-001", name: "Centrum", awishDeviceNos: ["90000001"] },
    { id: "b", code: "BL-002", name: "Galleria", awishDeviceNos: ["90000002"] },
    { id: "c", code: "BL-010", name: "Station", awishDeviceNos: [] },
  ];
  const ref = (p: Partial<Parameters<typeof suggestNayaxMachine>[0]>) => ({
    id: null,
    name: null,
    serial: null,
    device: null,
    operatorId: null,
    ...p,
  });
  it("koden i namnet", () => {
    expect(suggestNayaxMachine(ref({ name: "Binderlab BL-002 Galleria" }), machines)).toBe("b");
    expect(suggestNayaxMachine(ref({ name: "bl001" }), machines)).toBe("a");
    // BL-0010 är inte BL-001.
    expect(suggestNayaxMachine(ref({ name: "BL-0010" }), machines)).toBeNull();
  });
  it("Awishs maskinnummer i ett av Nayax fält", () => {
    expect(suggestNayaxMachine(ref({ operatorId: "90000002" }), machines)).toBe("b");
  });
  it("samma namn", () => {
    expect(suggestNayaxMachine(ref({ name: "station" }), machines)).toBe("c");
  });
  it("okänd", () => {
    expect(suggestNayaxMachine(ref({ name: "Maskin 7", id: "942001" }), machines)).toBeNull();
  });
});
