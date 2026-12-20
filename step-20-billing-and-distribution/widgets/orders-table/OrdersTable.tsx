import type { ListOrdersOutput, Table } from "../../src/sales/results";
import { count, DataTable } from "../library";

export interface OrdersTableProps {
  data: ListOrdersOutput;
  // The filters the model used, shown so the user knows what the table holds.
  filters: Record<string, unknown>;
  loadingMore?: boolean;
  moreError?: string | null;
  // Missing when there is no host to call back through (as in the tests).
  onLoadMore?: () => void;
}

const FILTERS = ["from", "to", "customer", "product"];

const COLUMNS: Table["columns"] = [
  { name: "order_ref", kind: "text", description: "The order number" },
  { name: "sale_date", kind: "date", description: "The day of the order" },
  { name: "customer", kind: "text", description: "Who placed it" },
  { name: "lines", kind: "integer", description: "Lines on the order" },
  { name: "units", kind: "integer", description: "Units on the order" },
  { name: "total", kind: "money", description: "The order's value" },
];

export function OrdersTable({ data, filters, loadingMore = false, moreError = null, onLoadMore }: OrdersTableProps) {
  const { orders, matching, nextCursor } = data;
  const applied = FILTERS.filter((key) => typeof filters[key] === "string").map((key) => `${key} ${String(filters[key])}`);
  const found =
    matching.orders === 0 ? "No orders match." : `${count(matching.orders, "order")} match, worth ${matching.revenue}. Showing ${orders.length}, newest first.`;
  return (
    <DataTable
      title="Orders"
      caption={`${found}${applied.length > 0 ? ` Filters: ${applied.join(", ")}.` : ""}`}
      busy={loadingMore}
      error={moreError}
      data={{ columns: COLUMNS, rows: orders }}
      empty="No orders to show."
      action={nextCursor && onLoadMore ? { label: "Show more orders", onPress: onLoadMore } : undefined}
    />
  );
}
