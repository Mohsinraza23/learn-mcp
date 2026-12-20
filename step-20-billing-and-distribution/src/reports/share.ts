import type { ServerContext } from "@modelcontextprotocol/server";
import { toolError } from "../errors";
import type { ToolDeps } from "../tools";

// What a report takes from the month's plan (step 20), for both tools that
// start one: refused if there isn't room, confirmed first if it is a large
// share (src/billing/gate.ts), then counted. Returns the tool's answer, or
// null when the months are counted and the report may start. The caller gives
// them back if it then doesn't.
export async function askAboutShare(
  { call, confirm }: Pick<ToolDeps, "call" | "confirm">,
  ctx: ServerContext,
  { tool, args, months, what }: { tool: string; args: Record<string, unknown>; months: number; what: string },
) {
  const { refusal, warning } = await call.billing.quote("report_months", months);
  if (refusal) {
    call.note("plan_limit");
    return toolError(refusal);
  }
  if (warning) {
    const stop = await confirm(ctx, { tool, args, summary: `Build ${what} (${months} month(s) of sales). ${warning}`, word: "REPORT" });
    if (stop) return stop;
  }
  const noRoom = await call.billing.take("report_months", months);
  if (noRoom) call.note("plan_limit");
  return noRoom ? toolError(noRoom) : null;
}
