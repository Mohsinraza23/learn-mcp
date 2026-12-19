import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { answerBusinessQuestionOutput } from "../../src/sales/results";
import { Status } from "../shared/Status";
import { useWidget } from "../shared/useWidget";
import { Answer } from "./Answer";
import "../shared/styles.css";

function App() {
  const { connectError, state } = useWidget("Stockroom sales answer", answerBusinessQuestionOutput);
  if (state.status !== "ready") return <Status state={state} connectError={connectError} what="answer" />;
  return <Answer data={state.data} />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
