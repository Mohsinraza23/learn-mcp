import type { ReportStatusOutput, ReportSummary } from "../../src/reports/results";
import type { ColumnKind, Table } from "../../src/sales/results";
import { BarChart } from "./BarChart";
import { DataTable } from "./DataTable";
import { CardRow, KpiCard } from "./KpiCard";
import { Meter } from "./Meter";
import { type Action, Panel, type PanelProps } from "./Panel";

export interface ReportProps extends PanelProps {
  data: Pick<ReportStatusOutput, "progress" | "summary" | "reason" | "waiting_for_confirmation"> & {
    // It ended without being published, so its reason is shown as a problem.
    stopped: boolean;
  };
  action?: Action;
}

// A report that takes a while: progress first, then the finished thing in its
// place, put together from the other components.
export function Report({ data, action, ...panel }: ReportProps) {
  const { progress, summary, reason, stopped, waiting_for_confirmation } = data;
  return (
    <Panel {...panel} action={action}>
      {!summary && !stopped && <Meter done={progress.done} total={progress.total} label="Months read" />}
      {waiting_for_confirmation && <p className="notice">This report is large. The person who started it needs to confirm it in the chat before it is built.</p>}
      {reason && <p className={stopped ? "notice error" : "notice"}>{reason}</p>}
      {summary && <Finished summary={summary} />}
    </Panel>
  );
}

const column = (name: string, kind: ColumnKind, description: string) => ({ name, kind, description });
const REVENUE = column("revenue", "money", "Revenue");

function Finished({ summary }: { summary: ReportSummary }) {
  const months: Table = { columns: [column("month", "month", "Month"), REVENUE], rows: summary.by_month };
  const products: Table = { columns: [column("product", "text", "Product"), REVENUE], rows: summary.top_products.map((p) => ({ product: p.name, revenue: p.revenue })) };
  const customers: Table = { columns: [column("customer", "text", "Customer"), REVENUE], rows: summary.top_customers.map((c) => ({ customer: c.name, revenue: c.revenue })) };
  return (
    <div className="stack">
      <CardRow>
        <KpiCard title="Revenue" data={{ value: summary.revenue }} />
        <KpiCard title="Orders" data={{ value: summary.orders }} />
        <KpiCard title="Units" data={{ value: summary.units }} />
        <KpiCard title="Best month" data={{ value: summary.best_month }} />
      </CardRow>
      <BarChart level={2} title="Revenue by month" data={months} empty="No sales in this period." />
      {products.rows.length > 0 && <DataTable level={2} title="Top products" data={products} />}
      {customers.rows.length > 0 && <DataTable level={2} title="Top customers" data={customers} />}
      {summary.partial && <p className="muted">The top lists use each month's biggest products and customers only. The totals are complete.</p>}
    </div>
  );
}
