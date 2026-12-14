import { traced } from "../trace";
import { APPROVAL_EVENT, CONFIRMATION_EVENT, type ApprovalPayload, type ConfirmationPayload, type ReportParams } from "./report";

// What the report tools need from the Workflow engine: start a run, send it
// the approval, and ask how it is doing. A thin wrapper over the SALES_REPORT
// binding, so the tools never handle the binding itself and tests that don't
// use reports can pass a stand-in (test/fakes.ts).
export interface ReportRuns {
  start(reportId: string, params: ReportParams): Promise<void>;
  approve(reportId: string, payload: ApprovalPayload): Promise<void>;
  // Wakes a task that waits for its size to be confirmed (step 14).
  confirm(reportId: string, payload: ConfirmationPayload): Promise<void>;
  // Stops the run for good. Throws if it has already ended.
  terminate(reportId: string): Promise<void>;
  // The engine's view of the run, or null if it has no such instance (never
  // started, or older than the retention period: 3 days on the free plan).
  status(reportId: string): Promise<{ status: string; error: string | null } | null>;
}

// Each call to the engine gets a span, so a slow or failing engine isn't
// mistaken for a slow tool.
export function workflowRuns(binding: Workflow<ReportParams>): ReportRuns {
  const call = <T>(operation: string, reportId: string, work: () => Promise<T>) => traced(`workflow.${operation}`, { "app.report_id": reportId }, work);
  return {
    async start(reportId, params) {
      // The report_id is the instance ID, so the tools can find the run again
      // from the report's row. create() refuses a duplicate ID.
      await call("start", reportId, () => binding.create({ id: reportId, params }));
    },
    async approve(reportId, payload) {
      await call("approve", reportId, async () => (await binding.get(reportId)).sendEvent({ type: APPROVAL_EVENT, payload }));
    },
    async confirm(reportId, payload) {
      await call("confirm", reportId, async () => (await binding.get(reportId)).sendEvent({ type: CONFIRMATION_EVENT, payload }));
    },
    async terminate(reportId) {
      await call("terminate", reportId, async () => (await binding.get(reportId)).terminate());
    },
    async status(reportId) {
      let instance;
      try {
        instance = await binding.get(reportId);
      } catch {
        return null;
      }
      const found = instance;
      const { status, error } = await call("status", reportId, () => found.status());
      // The error's kind and a short message only: enough for the model to
      // explain, never a stack.
      return { status, error: error ? `${error.name}: ${error.message}`.slice(0, 200) : null };
    },
  };
}
