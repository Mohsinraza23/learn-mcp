import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { kpisOutput } from "../../src/inventory/results";
import { Status } from "../shared/Status";
import { useWidget } from "../shared/useWidget";
import { KpiDashboard } from "./KpiDashboard";
import "../shared/styles.css";

function App() {
  const { connectError, state } = useWidget("Stockroom inventory dashboard", kpisOutput);
  if (state.status !== "ready") return <Status state={state} connectError={connectError} what="key figures" />;
  return <KpiDashboard data={state.data} />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
