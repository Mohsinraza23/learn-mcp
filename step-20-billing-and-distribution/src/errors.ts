import type { ServerContext } from "@modelcontextprotocol/server";
import { UNCOUNTED } from "./billing/gate";
import type { AuditOutcome, CallRecorder } from "./audit";
import { isQuestion } from "./confirm";
import { DatabaseTimeoutError, describeError } from "./db";
import type { TenantContext } from "./tenant";
import { traced } from "./trace";
import { markUntrusted } from "./untrusted";

// ---- Errors the model can act on ------------------------------------------

// A tool error is a normal result with isError set: the model reads the text
// and can try something else. Throwing would end the call with no next step.
export function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

// ---- One log line per tool call ---------------------------------------------

// Who a log line is about: the request's company, user and request ID, taken
// from the tenant context. Never the token.
export type CallLogContext = Pick<TenantContext, "requestId" | "orgId" | "userId">;

// ok: the tool answered. refused: it returned a tool error the model can act
// on (a bad cursor, a 403, an unknown customer). failed: it threw, and the
// model got the "problem on the server" message.
// The audit log adds two more: see AuditOutcome in src/audit.ts.
export type CallOutcome = "ok" | "refused" | "failed";

// The one structured line each tool call writes (book lesson 18.12, rule 6).
// It names the request, company, user, tool, outcome and duration, and is the
// same shape for every tool, so one query in Workers Logs covers them all. It never
// holds the tool's inputs or results, rows, SQL, connection strings or the
// token: logs are read by people outside the company (19.10). A failure adds
// only describeError's fields: the kind of error, never its text.
export interface ToolCallLog {
  event: "tool_call";
  requestId: string;
  orgId: string;
  userId: string;
  tool: string;
  outcome: AuditOutcome;
  durationMs: number;
  error?: Record<string, string>;
}

export function logToolCall(line: ToolCallLog): void {
  // A failure goes to the error level, so it stands out in `npx cf observability tail`.
  if (line.outcome === "failed") console.error(line);
  else console.log(line);
}

const isToolError = (result: unknown): boolean =>
  typeof result === "object" && result !== null && (result as { isError?: unknown }).isError === true;

// The SDK turns anything a handler throws into a tool error whose text is the
// raw error message: internal details the model can't act on. So every
// handler runs inside this. It writes the call's log line, and on a failure
// tells the model what to do next.
//
// Because the handler is passed through this function, TypeScript can no longer
// work out its argument type from the input schema, so each handler names its
// type (ListMembersInput and so on).
//
// It also adds the call to the company's audit log (src/audit.ts), with the
// same facts as the log line. A call refused before the handler runs (a missing
// scope, or input that fails the schema) never reaches here; src/index.ts
// logs and records those.
export function recoverable<A, R>(call: CallRecorder, tool: string, nextStep: string, handler: (args: A, ctx: ServerContext) => Promise<R>) {
  return async (args: A, ctx: ServerContext) => {
    call.begin();
    const started = Date.now();
    const line = (outcome: AuditOutcome, error?: Record<string, string>): ToolCallLog => ({
      event: "tool_call",
      requestId: call.requestId,
      orgId: call.orgId,
      userId: call.userId,
      tool,
      outcome,
      durationMs: Date.now() - started,
      ...(error ? { error } : {}),
    });

    // Whether this call was counted against the plan, so it can be given back
    // if the server, not the caller, is why it failed.
    let counted = false;
    try {
      // The plan first (step 20), before any of the tool's own code.
      const refusal = await call.billing.admit(tool);
      if (refusal) {
        call.note("plan_limit");
        logToolCall(line("refused"));
        call.record(tool, "refused", Date.now() - started);
        return toolError(refusal);
      }
      counted = !UNCOUNTED.includes(tool);
      // One span per call, with the log line's facts. The transactions and
      // queue messages the tool makes appear inside it.
      const { result, outcome } = await traced("tool.call", { "app.tool": tool, "app.org_id": call.orgId, "app.user_id": call.userId, "app.request_id": call.requestId }, async (span) => {
        const result = await handler(args, ctx);
        const outcome = isQuestion(result) ? ("asked" as const) : isToolError(result) ? ("refused" as const) : ("ok" as const);
        span.setAttributes({ "app.outcome": outcome });
        return { result, outcome };
      });
      logToolCall(line(outcome));
      call.record(tool, outcome, Date.now() - started);
      return outcome === "asked" ? result : markUntrusted(tool, result);
    } catch (error) {
      if (counted) await call.billing.giveBack("tool_calls", 1).catch(() => {});
      // Only what kind of error it was, never its full text: a Postgres error
      // can quote row values (its detail says which key already exists, for
      // example).
      logToolCall(line("failed", describeError(error)));
      call.record(tool, "failed", Date.now() - started);
      // A database that doesn't answer in time gets its own message, so the
      // model can tell the user exactly what happened.
      if (error instanceof DatabaseTimeoutError) {
        return toolError(
          `${tool} could not finish because the sales database did not answer in time (${error.message}) This is a problem on the server, not in your request. ${nextStep}`,
        );
      }
      return toolError(`${tool} could not finish because of a problem on the server, not in your request. ${nextStep}`);
    }
  };
}

export const TRY_AGAIN =
  "This is usually temporary: try the same call again in a few seconds. If it fails again, tell the user the Stockroom server is having a problem.";
