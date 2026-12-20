import type { ReactNode } from "react";
import type { Table } from "../../src/sales/results";
import { show } from "./format";
import { Panel, type PanelProps } from "./Panel";

export interface BarChartProps extends PanelProps {
  data: Table;
  empty?: string;
  // Buttons above the bars, such as another way to group them.
  controls?: ReactNode;
}

// Which column names each bar, and which gives its length: the first text,
// month or date column, and the first money column.
const barColumns = (data: Table) => ({
  label: data.columns.find((c) => c.kind === "text" || c.kind === "month" || c.kind === "date"),
  value: data.columns.find((c) => c.kind === "money"),
});

// Horizontal bars drawn with plain elements (no chart library, so the widgets
// stay small). One measure, so one colour and no legend. Lengths are relative
// to the biggest value; the label and the amount are the exact text the server
// sent, and each row reads as "label: amount" to a screen reader.
export function BarChart({ data, empty = "Nothing to chart.", controls, ...panel }: BarChartProps) {
  const { label, value } = barColumns(data);
  const amounts = data.rows.map((row) => Number(value ? row[value.name] : 0) || 0);
  const biggest = Math.max(0, ...amounts);
  return (
    <Panel {...panel}>
      {controls}
      {data.rows.length === 0 || !label || !value ? (
        <p className="notice">{empty}</p>
      ) : (
        <ul className="bars" aria-label={`${panel.title}: ${value.description}`}>
          {data.rows.map((row, index) => {
            const name = show(row[label.name]);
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
                  {show(row[value.name])}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}
