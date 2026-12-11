import type { GetSalesSummaryOutput } from "../../src/sales/results";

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

// Which column names each bar, and which gives its length: the first text or
// month column, and the first money column (revenue, or total spent).
function barColumns(data: GetSalesSummaryOutput) {
  const label = data.columns.find((c) => c.kind === "text" || c.kind === "month" || c.kind === "date");
  const value = data.columns.find((c) => c.kind === "money");
  return { label, value };
}

// A horizontal bar chart drawn with plain elements (no chart library, so the
// widget stays small). Bar lengths are relative to the biggest value; the
// label and amount beside each bar are the exact text the server sent, put on
// the page as text. The list has an accessible name, and each row reads as
// "label: amount" to a screen reader.
export function SalesChart({ data, switching = null, switchError = null, onGroup }: SalesChartProps) {
  const { label, value } = barColumns(data);
  const amounts = data.rows.map((row) => Number(value ? row[value.name] : 0) || 0);
  const biggest = Math.max(0, ...amounts);
  const range = data.from || data.to ? ` (${data.from ?? "first sale"} to ${data.to ?? "latest sale"})` : "";

  return (
    <section aria-labelledby="chart-title">
      <h1 id="chart-title">
        {data.title}
        {range}
      </h1>
      <p className="muted">
        In all: {data.totals.orders} order{data.totals.orders === 1 ? "" : "s"}, {data.totals.units} unit{data.totals.units === 1 ? "" : "s"},{" "}
        {data.totals.revenue}.{data.truncated ? ` Showing the first ${data.rows.length}; the totals include the rest.` : ""}
      </p>

      {onGroup && (
        <div className="toolbar" role="group" aria-label="Break the totals down">
          {GROUPS.map((group) => (
            <button
              key={group.value}
              type="button"
              aria-pressed={data.group_by === group.value}
              disabled={switching !== null}
              onClick={() => onGroup(group.value)}
            >
              {switching === group.value ? "Loading…" : group.label}
            </button>
          ))}
        </div>
      )}

      {switchError && (
        <p className="notice error" role="alert">
          {switchError}
        </p>
      )}

      {data.rows.length === 0 || !label || !value ? (
        <p className="notice">No sales to chart for this range.</p>
      ) : (
        <ul className="bars" aria-label={`${value.description} ${data.title}`}>
          {data.rows.map((row, index) => {
            const name = String(row[label.name] ?? "none");
            const amount = String(row[value.name] ?? "0.00");
            const width = biggest > 0 ? Math.max(1, Math.round(((amounts[index] ?? 0) / biggest) * 100)) : 0;
            return (
              <li className="bar-row" key={`${index}-${name}`}>
                <span className="bar-label" title={name}>
                  {name}
                </span>
                <span className="bar-track" aria-hidden="true">
                  <span className="bar-fill" style={{ width: `${width}%`, display: "block" }} />
                </span>
                <span className="bar-value">
                  <span className="visually-hidden">{name}: </span>
                  {amount}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
