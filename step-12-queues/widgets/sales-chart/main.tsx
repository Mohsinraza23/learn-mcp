import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { getSalesSummaryOutput } from "../../src/sales/results";
import { Status } from "../shared/Status";
import { pick, readResult, useWidget } from "../shared/useWidget";
import { type Group, SalesChart } from "./SalesChart";
import "../shared/styles.css";

// The range and size a regrouping keeps from the model's call.
const KEEP = ["from", "to", "limit"] as const;

function App() {
  const { app, connectError, state, setState, args } = useWidget("Stockroom sales chart", getSalesSummaryOutput);
  const [switching, setSwitching] = useState<Group | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);

  if (state.status !== "ready") return <Status state={state} connectError={connectError} what="sales totals" />;
  const data = state.data;

  // A button press calls get_sales_summary again through the host, with the
  // same range and a new group_by. The server answers for the caller's own
  // company, resolved from the token, as for any other call.
  async function regroup(group: Group) {
    if (!app || group === data.group_by) return;
    setSwitching(group);
    setSwitchError(null);
    try {
      const result = await app.callServerTool({ name: "get_sales_summary", arguments: { ...pick(args, KEEP), group_by: group } });
      const next = readResult(result, getSalesSummaryOutput);
      if (next.status === "ready") {
        setState(next);
        // Tell the model, quietly, what the user is now looking at, so a
        // follow-up question ("which month was best?") refers to this chart.
        void app
          .updateModelContext({ content: [{ type: "text", text: `The user switched the sales chart to: ${next.data.title}.` }] })
          .catch(() => undefined);
      } else {
        setSwitchError(next.status === "error" ? next.message : "Couldn't switch the chart.");
      }
    } catch {
      setSwitchError("Couldn't reach the server. Try again, or ask in the chat.");
    } finally {
      setSwitching(null);
    }
  }

  return (
    <SalesChart data={data} switching={switching} switchError={switchError} onGroup={app ? (group) => void regroup(group) : undefined} />
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
