import type { ReportStatusOutput } from "../../src/reports/results";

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

// Progress first, then the finished report. It has no connection to the host,
// so tests can render it on its own. Every value is put on the page as {text},
// which React escapes: a product named "<img onerror=...>" stays those characters.
export function TaskStatus({ data, refreshing = false, refreshError = null, onRefresh }: TaskStatusProps) {
  const { progress, summary } = data;
  const percent = progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0;
  const stopped = data.status === "refused" || data.status === "expired" || data.status === "failed";
  const biggest = Math.max(0, ...(summary?.by_month ?? []).map((m) => Number(m.revenue) || 0));

  return (
    <section aria-labelledby="report-title">
      <h1 id="report-title">
        Sales report, {data.from_month} to {data.to_month}
      </h1>
      <p className="muted" aria-live="polite">
        {headline(data)}.{!summary && !stopped ? ` ${progress.done} of ${progress.total} months read.` : ""}
      </p>

      {!summary && !stopped && (
        <div className="bar-track" role="progressbar" aria-label="Months read" aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.done}>
          <div className="bar-fill" style={{ width: `${percent}%` }} />
        </div>
      )}
      {data.waiting_for_confirmation && <p className="notice">This report is large. The person who started it needs to confirm it in the chat before it is built.</p>}
      {data.reason && <p className={stopped ? "notice error" : "notice"}>{data.reason}</p>}

      {summary && (
        <>
          <p>
            <strong>{summary.revenue}</strong> from {summary.orders} order{summary.orders === 1 ? "" : "s"} and {summary.units} unit{summary.units === 1 ? "" : "s"}
            {summary.best_month ? `. Best month: ${summary.best_month}` : ""}.
          </p>
          <ul className="bars" aria-label="Revenue by month">
            {summary.by_month.map((m) => (
              <li className="bar-row" key={m.month}>
                <span className="bar-label">{m.month}</span>
                <span className="bar-track" aria-hidden="true">
                  <span className="bar-fill" style={{ width: `${biggest > 0 ? Math.round(((Number(m.revenue) || 0) / biggest) * 100) : 0}%`, display: "block" }} />
                </span>
                <span className="bar-value">{m.revenue}</span>
              </li>
            ))}
          </ul>
          <TopList title="Top products" rows={summary.top_products} />
          <TopList title="Top customers" rows={summary.top_customers} />
          {summary.partial && <p className="muted">The top lists use each month's biggest products and customers only. The totals are complete.</p>}
        </>
      )}

      {refreshError && (
        <p className="notice error" role="alert">
          {refreshError}
        </p>
      )}
      {!data.finished && onRefresh && (
        <div className="toolbar">
          <button type="button" onClick={onRefresh} disabled={refreshing}>
            {refreshing ? "Checking…" : "Check again"}
          </button>
        </div>
      )}
    </section>
  );
}

function TopList({ title, rows }: { title: string; rows: { name: string; revenue: string }[] }) {
  if (rows.length === 0) return null;
  return (
    <div className="table-wrap" style={{ marginTop: 8 }}>
      <table>
        <thead>
          <tr>
            <th scope="col">{title}</th>
            <th scope="col" className="num">
              Revenue
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={`${index}-${row.name}`}>
              <td className="wrap">{row.name}</td>
              <td className="num">{row.revenue}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
