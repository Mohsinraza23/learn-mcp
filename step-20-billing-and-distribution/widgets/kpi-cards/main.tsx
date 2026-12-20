import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { getSalesKpisOutput } from "../../src/sales/results";
import { Status } from "../shared/Status";
import { useWidget } from "../shared/useWidget";
import { KpiCards } from "./KpiCards";
import "../shared/styles.css";

function App() {
  const { connectError, state } = useWidget("Stockroom key figures", getSalesKpisOutput);
  if (state.status !== "ready") return <Status state={state} connectError={connectError} what="key figures" />;
  return <KpiCards data={state.data} />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
