import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { listStockOutput } from "../../src/inventory/results";
import { Status } from "../shared/Status";
import { pick, readResult, useWidget } from "../shared/useWidget";
import { StockTable } from "./StockTable";
import "../shared/styles.css";

// The filters "Show more" repeats with each cursor; nothing else from the
// model's input is sent back.
const FILTER_KEYS = ["search", "supplier", "low_only", "limit"] as const;

function App() {
  const { app, connectError, state, setState, args } = useWidget("Stockroom stock table", listStockOutput);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);

  if (state.status !== "ready") return <Status state={state} connectError={connectError} what="stock" />;
  const data = state.data;

  // Calls list_stock THROUGH THE HOST, on the user's own connection: the
  // server checks the token and the company exactly as for the model's call.
  async function loadMore() {
    if (!app || !data.nextCursor) return;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const result = await app.callServerTool({ name: "list_stock", arguments: { ...pick(args, FILTER_KEYS), cursor: data.nextCursor } });
      const next = readResult(result, listStockOutput);
      if (next.status === "ready") setState({ status: "ready", data: { ...next.data, items: [...data.items, ...next.data.items] } });
      else setMoreError(next.status === "error" ? next.message : "Couldn't load more products.");
    } catch {
      setMoreError("Couldn't reach the server for more products. Try again, or ask in the chat.");
    } finally {
      setLoadingMore(false);
    }
  }

  return <StockTable data={data} loadingMore={loadingMore} moreError={moreError} onLoadMore={app ? () => void loadMore() : undefined} />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
