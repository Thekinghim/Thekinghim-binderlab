import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("./settlement-actions", () => ({
  CarryDifferenceButton: () => <button type="button">Lägg på nästa avräkning</button>,
  CreateSettlementsButton: () => null,
  InviteStoreButton: () => null,
  MarkPaidButton: () => null,
  RecomputeButton: () => null,
  RemoveCorrectionButton: () => null,
  UndoPaidButton: () => null,
}));
vi.mock("./payment-actions", () => ({
  DeletePaymentButton: () => null,
  RegisterPaymentButton: () => null,
  SettledPaymentButton: () => null,
}));
vi.mock("../../_manad/period-controls", () => ({
  CloseMonthButton: () => null,
  ReopenMonthButton: () => null,
}));

const { PaidCompare } = await import("./settlements-view");
type Row = Parameters<typeof PaidCompare>[0]["row"];

const base = {
  id: "r1",
  storeId: "s1",
  storeName: "Exempelbutiken",
  month: "2026-11",
  paidOn: "2026-12-15",
  paidOre: 444_892,
  reportOre: 617_128,
  liveOre: 619_828,
  correctedOre: 0,
  differenceOre: 0,
  corrections: [],
  carryTarget: null,
  settledAdjustOre: 0,
} as unknown as Row;

function render(row: Partial<Row>): string {
  return renderToStaticMarkup(<PaidCompare row={{ ...base, ...row } as Row} canEdit />);
}

describe("PaidCompare", () => {
  it("visar inte den röda jämförelsen på en slutreglerad betalning", () => {
    const html = render({ settledAdjustOre: 174_936, differenceOre: -21_534 });
    expect(html).not.toContain("text-signal-fg");
    expect(html).not.toContain("Rapporten butiken fick");
    expect(html).toContain("215,34");
  });

  it("visar inget alls när slutreglerat och ingen skillnad finns", () => {
    expect(render({ settledAdjustOre: 174_936 })).toBe("");
  });

  it("visar jämförelsen som förut när betalningen inte är slutreglerad", () => {
    const html = render({});
    expect(html).toContain("text-signal-fg");
  });
});
