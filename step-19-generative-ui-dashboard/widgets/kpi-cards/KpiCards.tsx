import type { GetSalesKpisOutput } from "../../src/sales/results";
import { CardRow, KpiCard, Panel } from "../library";

// How one period went: a card for each figure beside the period before, and
// one for the monthly target when there is one.
export function KpiCards({ data }: { data: GetSalesKpisOutput }) {
  const { from, to, previous, kpis, target, unfinished } = data;
  return (
    <Panel
      title={`Sales, ${from} to ${to}`}
      caption={`Compared with ${previous.from} to ${previous.to}.${unfinished ? " This period isn't over yet." : ""}`}
    >
      <CardRow>
        {kpis.map((kpi) => (
          <KpiCard key={kpi.name} title={kpi.label} data={kpi} />
        ))}
        {target && (
          <KpiCard
            title="Monthly target"
            caption={`${target.sold} of ${target.monthly_target}${target.reached ? ", reached" : ""}`}
            data={{ value: `${target.percent}%`, progress: { done: target.percent, total: 100, label: "Share of the monthly target sold" } }}
          />
        )}
      </CardRow>
    </Panel>
  );
}
