import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { listOrdersOutput } from "../../src/sales/results";
import { Status } from "../shared/Status";
import { pick, readResult, useWidget } from "../shared/useWidget";
import { OrdersTable } from "./OrdersTable";
import "../shared/styles.css";

// The filters a "Show more" call repeats. list_orders wants the same filters
// with each cursor; nothing else from the model's input is sent back.
const FILTER_KEYS = ["from", "to", "customer", "product", "limit"] as const;

function App() {
  const { app, connectError, state, setState, args } = useWidget("Stockroom orders table", listOrdersOutput);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);

  if (state.status !== "ready") return <Status state={state} connectError={connectError} what="orders" />;
  const data = state.data;

  // The widget calls the tool back THROUGH THE HOST: callServerTool sends a
  // tools/call to the host, which forwards it to /mcp on the user's own
  // connection. So the server checks the token and re-resolves the company
  // exactly as for a call the model makes. The cursor is bound to this company
  // and user (src/sales/orders.ts), so it can't page through anyone else's.
  async function loadMore() {
    if (!app || !data.nextCursor) return;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const result = await app.callServerTool({
        name: "list_orders",
        arguments: { ...pick(args, FILTER_KEYS), cursor: data.nextCursor },
      });
      const next = readResult(result, listOrdersOutput);
      if (next.status === "ready") {
        setState({ status: "ready", data: { ...next.data, orders: [...data.orders, ...next.data.orders] } });
      } else {
        setMoreError(next.status === "error" ? next.message : "Couldn't load more orders.");
      }
    } catch {
      setMoreError("Couldn't reach the server for more orders. Try again, or ask in the chat.");
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <OrdersTable
      data={data}
      filters={args}
      loadingMore={loadingMore}
      moreError={moreError}
      onLoadMore={app ? () => void loadMore() : undefined}
    />
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
