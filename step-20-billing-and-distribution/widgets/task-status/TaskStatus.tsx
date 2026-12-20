import type { ReportStatusOutput } from "../../src/reports/results";
import { Report } from "../library";

export interface TaskStatusProps {
  data: ReportStatusOutput;
  refreshing?: boolean;
  refreshError?: string | null;
  // Missing when there is no host to call back through (as in the tests).
  onRefresh?: () => void;
}

// What the report is doing, in words.
function headline(data: ReportStatusOutput): string {
  if (data.waiting_for_confirmation) return "Waiting for a confirmation";
  switch (data.status) {
    case "queued":
      return "Starting";
    case "running":
      return "Building the report";
    case "awaiting_approval":
      return "Built, waiting for approval";
    case "published":
      return "Published";
    case "refused":
      return data.summary ? "Not published" : "Cancelled";
    case "expired":
      return "Not approved in time";
    case "failed":
      return "Failed";
  }
}

// True while the report is being worked on, so asking again is worthwhile.
export const isBuilding = (data: ReportStatusOutput): boolean => (data.status === "queued" || data.status === "running") && !data.waiting_for_confirmation;

export function TaskStatus({ data, refreshing = false, refreshError = null, onRefresh }: TaskStatusProps) {
  const stopped = data.status === "refused" || data.status === "expired" || data.status === "failed";
  const progress = !data.summary && !stopped ? ` ${data.progress.done} of ${data.progress.total} months read.` : "";
  return (
    <Report
      title={`Sales report, ${data.from_month} to ${data.to_month}`}
      caption={`${headline(data)}.${progress}`}
      busy={refreshing}
      error={refreshError}
      data={{ ...data, stopped }}
      action={!data.finished && onRefresh ? { label: "Check again", busyLabel: "Checking…", onPress: onRefresh } : undefined}
    />
  );
}
