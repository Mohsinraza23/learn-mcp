import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { poCardOutput } from "../../src/inventory/results";
import { Status } from "../shared/Status";
import { readResult, useWidget } from "../shared/useWidget";
import { PoCard } from "./PoCard";
import "../shared/styles.css";

function App() {
  const { app, connectError, state, setState } = useWidget("Stockroom purchase order", poCardOutput);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (state.status !== "ready") return <Status state={state} connectError={connectError} what="purchase order" />;

  // Submitting the draft from the card: submit_po_draft through the host, on
  // the user's own connection. Its answer is the new order, shown in place.
  async function submit() {
    if (!app) return;
    setSubmitting(true);
    setError(null);
    try {
      const next = readResult(await app.callServerTool({ name: "submit_po_draft", arguments: {} }), poCardOutput);
      if (next.status === "ready") setState(next);
      else setError(next.status === "error" ? next.message : "The draft wasn't submitted.");
    } catch {
      setError("Couldn't reach the server. Nothing was submitted; try again, or ask in the chat.");
    } finally {
      setSubmitting(false);
    }
  }

  return <PoCard data={state.data} submitting={submitting} error={error} onSubmit={app ? () => void submit() : undefined} />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
