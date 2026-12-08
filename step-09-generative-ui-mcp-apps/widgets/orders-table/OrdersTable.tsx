import type { ListOrdersOutput } from "../../src/sales/results";

export interface OrdersTableProps {
  data: ListOrdersOutput;
  // The filters the model used, shown so the user knows what the table holds.
  filters: Record<string, unknown>;
  loadingMore?: boolean;
  moreError?: string | null;
  // Missing when there is no host to call back through (as in the tests).
  onLoadMore?: () => void;
}

const FILTER_LABELS: Record<string, string> = { from: "from", to: "to", customer: "customer", product: "product" };

// The table itself, with no connection to the host, so it can be rendered on
// its own in tests. Every value is put on the page as {text}: React escapes it,
// so a customer named "<img onerror=...>" shows up as those characters and
// never becomes an element. Money and dates stay the exact text the server sent.
export function OrdersTable({ data, filters, loadingMore = false, moreError = null, onLoadMore }: OrdersTableProps) {
  const { orders, matching, nextCursor } = data;
  const applied = Object.entries(FILTER_LABELS)
    .filter(([key]) => typeof filters[key] === "string")
    .map(([key, label]) => `${label} ${String(filters[key])}`);

  return (
    <section aria-labelledby="orders-title">
      <h1 id="orders-title">Orders</h1>
      <p className="muted">
        {matching.orders === 0
          ? "No orders match."
          : `${matching.orders} order${matching.orders === 1 ? "" : "s"} match, worth ${matching.revenue}. Showing ${orders.length}, newest first.`}
        {applied.length > 0 ? ` Filters: ${applied.join(", ")}.` : ""}
      </p>

      {orders.length > 0 && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Date</th>
                <th scope="col">Customer</th>
                <th scope="col" className="num">
                  Lines
                </th>
                <th scope="col" className="num">
                  Units
                </th>
                <th scope="col" className="num">
                  Total
                </th>
              </tr>
            </thead>
            <tbody>
              {orders.map((order) => (
                <tr key={order.order_ref}>
                  <td>{order.order_ref}</td>
                  <td>{order.sale_date}</td>
                  <td className="wrap">{order.customer}</td>
                  <td className="num">{order.lines}</td>
                  <td className="num">{order.units}</td>
                  <td className="num">{order.total}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {moreError && (
        <p className="notice error" role="alert">
          {moreError}
        </p>
      )}
      {nextCursor && onLoadMore && (
        <div className="toolbar">
          <button type="button" onClick={onLoadMore} disabled={loadingMore}>
            {loadingMore ? "Loading…" : "Show more orders"}
          </button>
        </div>
      )}
    </section>
  );
}
