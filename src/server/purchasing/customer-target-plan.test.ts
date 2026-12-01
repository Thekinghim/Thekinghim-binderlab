import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { toProduct } from "@/server/awish/grpc-client";

import { planTargets, targetLine, type TitleTargetInput } from "./customer-target-plan";

const TODAY = "2026-12-01";
const settings = { targetBp: 3333, cardFeeBp: 400 };

function title(over: Partial<TitleTargetInput> = {}): TitleTargetInput {
  return {
    titleId: "t-1",
    name: "Pack",
    current: { id: "p-1", validFrom: "2026-11-01", unitCostOre: 9_000, customerPriceOre: null },
    machines: [{ machineId: "m-1", priceOre: 17_900, commissionBp: 5000 }],
    inStock: false,
    ...over,
  };
}

describe("planTargets", () => {
  it("ny prisperiod i dag när dagens period är äldre", () => {
    const [t] = planTargets([title()], settings, TODAY);
    expect(t).toMatchObject({ kind: "ok", targetOre: 11_700, action: "insert", priceId: "p-1" });
  });

  it("skriver om dagens period när den är daterad i dag", () => {
    const [t] = planTargets(
      [
        title({
          current: { id: "p-2", validFrom: TODAY, unitCostOre: 9_000, customerPriceOre: 12_000 },
        }),
      ],
      settings,
      TODAY,
    );
    expect(t).toMatchObject({ action: "update", priceId: "p-2", targetOre: 11_700 });
  });

  it("inget när pris mot kund redan stämmer", () => {
    const [t] = planTargets(
      [
        title({
          current: {
            id: "p-1",
            validFrom: "2026-11-01",
            unitCostOre: 9_000,
            customerPriceOre: 11_700,
          },
        }),
      ],
      settings,
      TODAY,
    );
    expect(t!.action).toBe("none");
    expect(targetLine(t!, 3333, true)).toEqual({ tone: "ok", text: "Butiken får 33 %" });
  });

  it("olika pris i automaterna: det vanligaste, och det sägs", () => {
    const [t] = planTargets(
      [
        title({
          machines: [
            { machineId: "m-1", priceOre: 17_900, commissionBp: 5000 },
            { machineId: "m-2", priceOre: 17_900, commissionBp: 5000 },
            { machineId: "m-3", priceOre: 19_900, commissionBp: 5000 },
          ],
        }),
      ],
      settings,
      TODAY,
    );
    expect(t).toMatchObject({ salePriceOre: 17_900, mixedPrices: true, targetOre: 11_700 });
  });

  it("olika andel i butikerna: räknat på den vanligaste, och det sägs som en varning", () => {
    const [t] = planTargets(
      [
        title({
          current: {
            id: "p-1",
            validFrom: "2026-11-01",
            unitCostOre: 9_000,
            customerPriceOre: 11_700,
          },
          machines: [
            { machineId: "m-1", priceOre: 17_900, commissionBp: 5000 },
            { machineId: "m-2", priceOre: 17_900, commissionBp: 5000 },
            { machineId: "m-3", priceOre: 17_900, commissionBp: 4000 },
          ],
        }),
      ],
      settings,
      TODAY,
    );
    expect(t).toMatchObject({ commissionBp: 5000, mixedCommissions: true, action: "none" });
    expect(targetLine(t!, 3333, true)).toEqual({
      tone: "warning",
      text: "Olika andel i butikerna, räknat på 50 %",
    });
  });

  it("automater utan vinstdelning räknas inte", () => {
    const [t] = planTargets(
      [
        title({
          machines: [
            { machineId: "m-1", priceOre: 19_900, commissionBp: null },
            { machineId: "m-2", priceOre: 17_900, commissionBp: 5000 },
          ],
        }),
      ],
      settings,
      TODAY,
    );
    expect(t).toMatchObject({ salePriceOre: 17_900, mixedPrices: false, targetOre: 11_700 });
  });

  it("hoppar över och säger varför", () => {
    const plan = planTargets(
      [
        title({ titleId: "a", name: "A", machines: [], inStock: true }),
        title({ titleId: "b", name: "B", current: null }),
        title({
          titleId: "c",
          name: "C",
          machines: [{ machineId: "m", priceOre: 100, commissionBp: null }],
        }),
      ],
      settings,
      TODAY,
    );
    expect(plan.map((t) => [t.name, t.skip])).toEqual([
      ["A", "no_sale_price"],
      ["B", "no_purchase_price"],
      ["C", "no_profit_split"],
    ]);
    expect(targetLine(plan[1]!, 3333, true)).toEqual({
      tone: "warning",
      text: "Saknar inköpspris",
    });
  });

  it("av: en titel som inte ger målet varnar", () => {
    const [t] = planTargets([title()], settings, TODAY);
    expect(targetLine(t!, 3333, false)).toEqual({
      tone: "warning",
      text: "Pris mot kund ger inte butiken 33 %",
    });
  });
});

describe("Awish Products: varans pris", () => {
  it("läses i öre ur good.price", () => {
    const p = toProduct({
      id: "1",
      machine_id: "9",
      channel: { name: "A1" },
      good: { id: "5", name: "Pack", price: "179.00" },
      current_inventory: "3",
      inventory: "8",
    });
    expect(p.goodPriceOre).toBe(17_900);
    expect(
      toProduct({ id: "2", machine_id: "9", channel: { name: "A2" } }).goodPriceOre ?? null,
    ).toBeNull();
    expect(
      toProduct({ id: "3", machine_id: "9", channel: {}, good: { id: "6", name: "X", price: "" } })
        .goodPriceOre ?? null,
    ).toBeNull();
  });
});
