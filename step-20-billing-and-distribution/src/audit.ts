import type { Query } from "./db";
import { describeError } from "./db";
import type { CallOutcome } from "./errors";
import type { BillingGate } from "./billing/gate";
import type { TenantContext, TenantEnvelope } from "./tenant";
import type { TenantDatabase } from "./tenant-router";

// The audit log (step 16, migration 0016): who used which tool, when, and how
// it went, kept in the company's own database under its own row-level
// security, where its owners and admins can read it with list_audit_log.
//
// What a row NEVER holds: the tool's inputs or results, names, emails, order
// contents, tokens, confirmation tokens or webhook secrets. The user is their
// ID, and `detail` is one of a few fixed codes from this server's own code.
//
// The connector role may add rows and read them, and nothing else: no tool,
// and no bug in one, can change or delete what was recorded.

// asked: the tool answered with its confirmation question and did nothing.
// rejected: the call never reached the tool (a missing scope, bad input).
export type AuditOutcome = CallOutcome | "asked" | "rejected";

// A fixed code, never free text: see the CHECK in migration 0016.
export type AuditDetail =
  | "confirmed_by_form"
  | "confirmed_by_token"
  | "confirmation_declined"
  | "confirmation_invalid"
  | "missing_scope"
  | "invalid_request"
  | "rate_limited"
  | "not_a_member"
  | "not_an_admin"
  // Step 20: a monthly limit stopped the call; the plan ended while the work
  // was under way; and the plan that Stripe's event put the company on.
  | "plan_limit"
  | "plan_ended"
  | "plan_free"
  | "plan_pro"
  | "plan_team";

export interface AuditEntry {
  // The person, or the service identity of a job that no person is behind.
  actor: string;
  // The tool, or job:<name> for background work.
  action: string;
  outcome: AuditOutcome;
  requestId: string;
  durationMs?: number;
  detail?: AuditDetail | null;
}

// The identities of jobs with no person behind them. They hold no membership
// and no role, so any check of a person's rights refuses them.
export const SERVICE = {
  // Wakes every company's publisher once an hour. May only queue messages.
  eventSweep: "service:event-sweep",
  // Records that rows could not be imported. May never write an order.
  importDeadLetters: "service:import-dead-letters",
  // Puts a company on the plan Stripe says it pays for (step 20). Nothing else.
  stripe: "service:stripe-webhook",
} as const;

export async function writeAudit(query: Query, orgId: string, entry: AuditEntry): Promise<void> {
  await query(
    `INSERT INTO audit_log (org_id, actor, action, outcome, request_id, duration_ms, detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [orgId, entry.actor, entry.action, entry.outcome, entry.requestId, entry.durationMs ?? null, entry.detail ?? null],
  );
}

// The log line and the audit row of one request's tool calls.
export interface CallRecorder extends Pick<TenantContext, "requestId" | "orgId" | "userId"> {
  // How the call was approved, or why it was stopped; kept for its row.
  note(detail: AuditDetail): void;
  // Adds the row after the answer has gone out. Never throws and never delays
  // the call: a lost row is logged as an error instead.
  record(tool: string, outcome: AuditOutcome, durationMs?: number): void;
  // The tool's own code has started, so it will record its own outcome.
  begin(): void;
  // Whether begin() was called: if not, nothing has recorded this request.
  readonly reached: boolean;
  // The company's plan and monthly usage (step 20). recoverable() asks it
  // before every call.
  readonly billing: BillingGate;
}

export function callRecorder(tenant: TenantContext, database: Pick<TenantDatabase, "forTenant">, waitUntil: (work: Promise<unknown>) => void, billing: BillingGate): CallRecorder {
  let detail: AuditDetail | null = null;
  let reached = false;
  return {
    requestId: tenant.requestId,
    orgId: tenant.orgId,
    userId: tenant.userId,
    billing,
    get reached() {
      return reached;
    },
    begin() {
      reached = true;
    },
    note(code) {
      detail = code;
    },
    record(tool, outcome, durationMs) {
      const entry: AuditEntry = { actor: tenant.userId, action: tool, outcome, requestId: tenant.requestId, durationMs, detail };
      detail = null;
      waitUntil(
        database.forTenant(tenant, (query) => writeAudit(query, tenant.orgId, entry), { write: true }).catch((error: unknown) => {
          console.error({ event: "audit_failed", requestId: tenant.requestId, orgId: tenant.orgId, userId: tenant.userId, tool, outcome, error: describeError(error) });
        }),
      );
    },
  };
}

// For background work: the row goes in with the change it describes, in one
// transaction, so neither can exist without the other.
export const jobEntry = (envelope: TenantEnvelope, job: string, outcome: AuditOutcome, detail?: AuditDetail): AuditEntry => ({
  actor: envelope.userId,
  action: `job:${job}`,
  outcome,
  requestId: envelope.requestId,
  detail,
});

export interface AuditRow {
  entry_id: string;
  // Microseconds and all, so a page never repeats or skips a row.
  exact_at: string;
  at: string;
  actor: string;
  action: string;
  outcome: string;
  detail: string | null;
  request_id: string;
}

// Where the next page starts: just after this row.
export interface AuditPosition {
  at: string;
  entryId: string;
}

// ORDER BY names the table's own columns. A plain "at" would mean the text
// column of that name selected here, which is cut to whole seconds, so entries
// from one second would come back in any order and a page could skip some.
export function readAudit(query: Query, orgId: string, filter: { action: string | null; before: AuditPosition | null; limit: number }): Promise<AuditRow[]> {
  return query<AuditRow>(
    `SELECT entry_id::text AS entry_id, to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS exact_at,
            to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at, actor, action, outcome, detail, request_id
       FROM audit_log
      WHERE org_id = $1 AND ($2::text IS NULL OR action = $2)
        AND ($3::timestamptz IS NULL OR (at, entry_id) < ($3::timestamptz, $4::uuid))
      ORDER BY audit_log.at DESC, audit_log.entry_id DESC LIMIT $5`,
    [orgId, filter.action, filter.before?.at ?? null, filter.before?.entryId ?? null, filter.limit],
  );
}
