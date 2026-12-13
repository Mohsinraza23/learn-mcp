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

export function workflowRuns(binding: Workflow<ReportParams>): ReportRuns {
  return {
    async start(reportId, params) {
      // The report_id is the instance ID, so the tools can find the run again
      // from the report's row. create() refuses a duplicate ID.
      await binding.create({ id: reportId, params });
    },
    async approve(reportId, payload) {
      const instance = await binding.get(reportId);
      await instance.sendEvent({ type: APPROVAL_EVENT, payload });
    },
    async confirm(reportId, payload) {
      const instance = await binding.get(reportId);
      await instance.sendEvent({ type: CONFIRMATION_EVENT, payload });
    },
    async terminate(reportId) {
      const instance = await binding.get(reportId);
      await instance.terminate();
    },
    async status(reportId) {
      let instance;
      try {
        instance = await binding.get(reportId);
      } catch {
        return null;
      }
      const { status, error } = await instance.status();
      // The error's kind and a short message only: enough for the model to
      // explain, never a stack.
      return { status, error: error ? `${error.name}: ${error.message}`.slice(0, 200) : null };
    },
  };
}
