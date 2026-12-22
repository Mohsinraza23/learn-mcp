import type { ListStockOutput } from "../../src/inventory/results";
import { Meter, Panel } from "../library";

export interface StockTableProps {
  data: ListStockOutput;
  loadingMore?: boolean;
  moreError?: string | null;
  // Missing when there is no host to call through.
  onLoadMore?: () => void;
}

// Stock on hand per product. "Low" is said in words, never by colour alone,
// and the meter shows on hand against twice the reorder point, so a product
// exactly at its reorder point shows half full.
export function StockTable({ data, loadingMore = false, moreError = null, onLoadMore }: StockTableProps) {
  const { items, matching, low_matching, nextCursor, currency } = data;
  const caption = matching === 0 ? undefined : `${items.length} of ${matching} product${matching === 1 ? "" : "s"} shown, ${low_matching} low.`;
  return (
    <Panel
      title="Stock on hand"
      caption={caption}
      busy={loadingMore}
      error={moreError}
      action={nextCursor && onLoadMore ? { label: "Show more", busyLabel: "Loading…", onPress: onLoadMore } : undefined}
    >
      {items.length === 0 ? (
        <p className="notice">No active products match.</p>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">SKU</th>
                <th scope="col">Product</th>
                <th scope="col" className="num">On hand</th>
                <th scope="col" className="num">Reorder at</th>
                <th scope="col">Level</th>
                <th scope="col">Status</th>
                <th scope="col" className="num">Unit cost ({currency})</th>
                <th scope="col">Supplier</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <tr key={item.sku}>
                  <td>{item.sku}</td>
                  <td className="wrap">{item.name}</td>
                  <td className="num">
                    {item.on_hand} {item.unit}
                  </td>
                  <td className="num">{item.reorder_point}</td>
                  <td style={{ minWidth: "6rem" }}>
                    <Meter done={item.on_hand} total={Math.max(1, item.reorder_point * 2)} label={`${item.sku} stock level`} />
                  </td>
                  <td>{item.on_hand <= 0 ? "Out of stock" : item.low ? `Low: reorder ${item.suggested_qty}` : "OK"}</td>
                  <td className="num">{item.unit_cost}</td>
                  <td className="wrap">{item.supplier ?? "–"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}
