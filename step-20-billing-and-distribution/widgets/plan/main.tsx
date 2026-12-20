import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { myPlanOutput } from "../../src/billing/plans";
import { Status } from "../shared/Status";
import { useWidget } from "../shared/useWidget";
import { Plan } from "./Plan";
import "../shared/styles.css";

function App() {
  const { app, connectError, state } = useWidget("Stockroom plan", myPlanOutput);
  const [error, setError] = useState<string | null>(null);
  if (state.status !== "ready") return <Status state={state} connectError={connectError} what="plan" />;
  const { plans_url } = state.data;
  // The standard way out of a widget: the host asks, then opens the browser.
  async function openPlans() {
    const refused = `Your app didn't open the page. Open it yourself: ${plans_url}`;
    try {
      const result = await app?.openLink({ url: plans_url });
      setError(result && !result.isError ? null : refused);
    } catch {
      setError(refused);
    }
  }
  return <Plan data={state.data} onOpenPlans={openPlans} error={error} />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
