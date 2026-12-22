import type { ReactNode } from "react";
import { type Cell, show } from "./format";
import { Panel, type PanelProps } from "./Panel";
import { Meter } from "./Meter";

export interface KpiData {
  value: Cell;
  // The same figure one period earlier. Leave it out when nothing is compared.
  previous?: Cell;
  // As text with its sign, such as "-12.5" or "8.0". null: can't be worked out.
  change_percent?: string | null;
  // How far along the way to a goal, such as a monthly target.
  progress?: { done: number; total: number; label: string };
}

// One number with its name, and how it compares. The change is said in words
// and with an arrow, never by colour alone, and its colour is neutral: whether
// "fewer orders" is bad news is for the reader to say.
export function KpiCard({ data, level = 2, ...panel }: PanelProps & { data: KpiData }) {
  const { value, previous, change_percent, progress } = data;
  return (
    <div className="card">
      <Panel {...panel} level={level}>
        <p className="figure">{show(value)}</p>
        {change_percent !== undefined && <p className="muted">{changeText(change_percent, previous)}</p>}
        {progress && <Meter {...progress} />}
      </Panel>
    </div>
  );
}

export function changeText(percent: string | null, previous: Cell): string {
  if (percent === null) return `No comparison (was ${show(previous)})`;
  const change = Number(percent);
  if (change === 0) return `No change from ${show(previous)}`;
  return `${change > 0 ? "▲ Up" : "▼ Down"} ${percent.replace("-", "")}% from ${show(previous)}`;
}

// Cards side by side, as many as fit.
export const CardRow = ({ children }: { children: ReactNode }) => <div className="cards">{children}</div>;
