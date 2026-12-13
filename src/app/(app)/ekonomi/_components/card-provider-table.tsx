"use client";

/** Sålt och inkommet per månad och kortsystem (Ekonomi → Kortsystem). */

import { DataTable, type Column } from "@/components/ui/data-table";
import { formatCsvNumber } from "@/lib/format";

import { monthText, sek } from "../_lib/view";

export type ProviderMonthRow = {
  month: string;
  nayaxSalesOre: number;
  nayaxReceivedOre: number;
  loomisSalesOre: number;
  loomisReceivedOre: number;
};

function money(
  key: string,
  header: string,
  value: (r: ProviderMonthRow) => number,
  hideOnMobile = false,
): Column<ProviderMonthRow> {
  return {
    key,
    header,
    numeric: true,
    hideOnMobile,
    sortValue: value,
    render: (r) => sek(value(r)),
    csv: (r) => formatCsvNumber(value(r) / 100),
  };
}

const COLUMNS: ReadonlyArray<Column<ProviderMonthRow>> = [
  {
    key: "manad",
    header: "Månad",
    sortValue: (r) => r.month,
    render: (r) => <span className="text-fg">{monthText(r.month)}</span>,
    csv: (r) => r.month,
  },
  money("nayax-salt", "Nayax sålt", (r) => r.nayaxSalesOre, true),
  money("nayax-in", "Nayax in", (r) => r.nayaxReceivedOre),
  money("loomis-salt", "Loomis sålt", (r) => r.loomisSalesOre, true),
  money("loomis-in", "Loomis in", (r) => r.loomisReceivedOre),
];

export function CardProviderTable({ rows }: { rows: ProviderMonthRow[] }) {
  return (
    <DataTable
      columns={COLUMNS}
      rows={rows}
      rowKey={(r) => r.month}
      caption="Sålt och inkommet per månad och kortsystem"
      exportFileName="kortsystem"
    />
  );
}
