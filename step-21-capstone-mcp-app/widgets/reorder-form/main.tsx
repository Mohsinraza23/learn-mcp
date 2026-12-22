import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { poCardOutput, reorderFormOutput } from "../../src/inventory/results";
import { Status } from "../shared/Status";
import { readResult, useWidget } from "../shared/useWidget";
import { type Outcome, ReorderForm } from "./ReorderForm";
import "../shared/styles.css";

function App() {
  const { app, connectError, state } = useWidget("Stockroom reorder form", reorderFormOutput);
  if (state.status !== "ready") return <Status state={state} connectError={connectError} what="reorder form" />;

  // Both buttons call tools THROUGH THE HOST, on the user's own connection,
  // so the server checks the token, the company and the rate limit as for any
  // call. "set" mode: the form's quantity is the line's quantity.
  async function callCard(name: string, args: Record<string, unknown>) {
    if (!app) return { ok: false as const, message: "Not connected to the chat." };
    try {
      const result = readResult(await app.callServerTool({ name, arguments: args }), poCardOutput);
      return result.status === "ready" ? { ok: true as const, card: result.data } : { ok: false as const, message: result.status === "error" ? result.message : "Nothing was changed." };
    } catch {
      return { ok: false as const, message: "Couldn't reach the server. Nothing was changed; try again, or ask in the chat." };
    }
  }

  const onAdd = async (change: { supplier: string; lines: { sku: string; quantity: number }[] }) => {
    const r = await callCard("add_to_po_draft", { supplier: change.supplier, lines: change.lines, mode: "set" });
    return (r.ok && r.card.draft ? { ok: true, value: r.card.draft } : { ok: false, message: r.ok ? "Nothing was changed." : r.message }) satisfies Outcome<unknown>;
  };
  const onSubmit = async () => {
    const r = await callCard("submit_po_draft", {});
    return (r.ok && r.card.order ? { ok: true, value: r.card.order } : { ok: false, message: r.ok ? "The draft wasn't submitted." : r.message }) satisfies Outcome<unknown>;
  };

  return <ReorderForm data={state.data} onAdd={app ? onAdd : undefined} onSubmit={app ? onSubmit : undefined} />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
