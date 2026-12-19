import type { AnswerBusinessQuestionOutput } from "../../src/sales/results";
import type { QuestionName } from "../../src/sales/schema";
import { BarChart, CardRow, DataTable, KpiCard, labelOf, Panel, rangeText } from "../library";

// What suits each answer: one row of figures as cards, an amount per group as
// bars, and rows to look things up in as a table. A question added to the
// server without a line here doesn't compile.
const VIEWS: Record<QuestionName, "cards" | "chart" | "table"> = {
  revenue_summary: "cards",
  average_order_value: "cards",
  monthly_revenue: "chart",
  top_products: "chart",
  best_customers: "chart",
  revenue_by_category: "chart",
  revenue_by_city: "chart",
  repeat_customers: "table",
  largest_orders: "table",
  price_changes: "table",
};

export function Answer({ data }: { data: AnswerBusinessQuestionOutput }) {
  const cut = data.truncated ? ` Showing the first ${data.rows.length}.` : "";
  const panel = { title: data.title, caption: `${rangeText(data.from, data.to)}.${cut}` };
  // A question this screen doesn't know yet still shows, as a table.
  const view = Object.hasOwn(VIEWS, data.question) ? VIEWS[data.question as QuestionName] : "table";
  const [only] = data.rows;

  if (view === "cards" && only) {
    return (
      <Panel {...panel}>
        <CardRow>
          {data.columns.map((column) => (
            <KpiCard key={column.name} title={labelOf(column.name)} data={{ value: only[column.name] }} />
          ))}
        </CardRow>
      </Panel>
    );
  }
  if (view === "chart") return <BarChart {...panel} data={data} empty="No sales in this range." />;
  return <DataTable {...panel} data={data} empty="Nothing matches in this range." />;
}
