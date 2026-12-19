import type { GetSalesSummaryOutput } from "../../src/sales/results";
import { BarChart, count, rangeText } from "../library";

export const GROUPS = [
  { value: "month", label: "By month" },
  { value: "product", label: "By product" },
  { value: "customer", label: "By customer" },
] as const;
export type Group = (typeof GROUPS)[number]["value"];

export interface SalesChartProps {
  data: GetSalesSummaryOutput;
  // The grouping being loaded after a button press, or null.
  switching?: Group | null;
  switchError?: string | null;
  onGroup?: (group: Group) => void;
}

export function SalesChart({ data, switching = null, switchError = null, onGroup }: SalesChartProps) {
  const { orders, units, revenue } = data.totals;
  const cut = data.truncated ? ` Showing the first ${data.rows.length}; the totals include the rest.` : "";
  return (
    <BarChart
      title={data.title}
      caption={`${rangeText(data.from, data.to)}. In all: ${count(orders, "order")}, ${count(units, "unit")}, ${revenue}.${cut}`}
      busy={switching !== null}
      error={switchError}
      data={data}
      empty="No sales to chart for this range."
      controls={
        onGroup && (
          <div className="toolbar" role="group" aria-label="Break the totals down">
            {GROUPS.map((group) => (
              <button key={group.value} type="button" aria-pressed={data.group_by === group.value} disabled={switching !== null} onClick={() => onGroup(group.value)}>
                {switching === group.value ? "Loading…" : group.label}
              </button>
            ))}
          </div>
        )
      }
    />
  );
}
