import { StrictMode, useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { statusOutput } from "../../src/reports/results";
import { Status } from "../shared/Status";
import { readResult, useWidget } from "../shared/useWidget";
import { isBuilding, TaskStatus } from "./TaskStatus";
import "../shared/styles.css";

// While the report is being built, the widget asks again by itself: every 4
// seconds, for about 4 minutes at most, so a screen left open doesn't poll for
// ever. After that, or while the report waits for a person, there is a button.
const POLL_MS = 4000;
const MAX_POLLS = 60;

function App() {
  const { app, connectError, state, setState } = useWidget("Stockroom report status", statusOutput);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const polls = useRef(0);

  const data = state.status === "ready" ? state.data : null;
  const reportId = data?.report_id;
  const building = data !== null && isBuilding(data);

  // Calls get_report_status through the host, on the user's own connection, so
  // the server checks the company again, as for any other call.
  const refresh = useCallback(async () => {
    if (!app || !reportId) return;
    setRefreshing(true);
    setRefreshError(null);
    try {
      const next = readResult(await app.callServerTool({ name: "get_report_status", arguments: { report_id: reportId } }), statusOutput);
      if (next.status === "ready") setState(next);
      else setRefreshError(next.status === "error" ? next.message : "Couldn't check the report.");
    } catch {
      setRefreshError("Couldn't reach the server. Try again, or ask in the chat.");
    } finally {
      setRefreshing(false);
    }
  }, [app, reportId, setState]);

  // One timer per answer: each new state schedules the next check, and an
  // error stops the polling and leaves the button.
  useEffect(() => {
    if (!app || !building || refreshing || refreshError || polls.current >= MAX_POLLS) return;
    const timer = setTimeout(() => {
      polls.current += 1;
      void refresh();
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [app, building, refreshing, refreshError, refresh]);

  if (state.status !== "ready") return <Status state={state} connectError={connectError} what="report status" />;
  return <TaskStatus data={state.data} refreshing={refreshing} refreshError={refreshError} onRefresh={app ? () => void refresh() : undefined} />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
