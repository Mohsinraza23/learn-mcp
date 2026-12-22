import type { KpisOutput } from "../../src/inventory/results";
import type { Table } from "../../src/widgets/table";
import { CardRow, DataTable, KpiCard, Panel } from "../library";

// The stockroom at a glance: six key figures, then the emptiest low items.
// Figures are the exact text the server sent; nothing is recalculated here.
export function KpiDashboard({ data }: { data: KpisOutput }) {
  const k = data;
  const low: Table = {
    columns: [
      { name: "sku", kind: "text", description: "SKU" },
      { name: "product", kind: "text", description: "Product" },
      { name: "on_hand", kind: "integer", description: "On hand" },
      { name: "reorder_at", kind: "integer", description: "Reorder point" },
      { name: "suggested", kind: "integer", description: "Suggested reorder quantity" },
      { name: "supplier", kind: "text", description: "Preferred supplier" },
    ],
    rows: k.low_items.map((i) => ({ sku: i.sku, product: i.name, on_hand: i.on_hand, reorder_at: i.reorder_point, suggested: i.suggested_qty, supplier: i.supplier })),
  };
  return (
    <Panel title="Stockroom overview" caption={`Amounts in ${k.currency}.`}>
      <CardRow>
        <KpiCard title="Stock value" data={{ value: k.stock_value }} caption={`${k.products} active products`} />
        <KpiCard title="Low stock" data={{ value: k.low_stock, progress: { done: k.products - k.low_stock, total: Math.max(1, k.products), label: "Products above their reorder point" } }} caption={`${k.stock_outs} out of stock`} />
        <KpiCard title="Open orders" data={{ value: k.open_pos }} caption={`Worth ${k.open_po_value}`} />
        <KpiCard
          title="Waiting for approval"
          data={{ value: k.awaiting_approval }}
          caption={k.oldest_awaiting_hours === null ? "Nothing waiting" : `Oldest waiting ${k.oldest_awaiting_hours} h`}
        />
        <KpiCard title="Late deliveries" data={{ value: k.late_deliveries }} caption="Past their expected date" />
        <KpiCard title="Open reminders" data={{ value: k.open_reminders }} caption="Approvals and deliveries" />
      </CardRow>
      <DataTable title="Emptiest low items" level={2} data={low} empty="Nothing is low. Well stocked." caption={k.low_items.length ? "Ask to reorder, or open the reorder form." : undefined} />
    </Panel>
  );
}
