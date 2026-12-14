import type { ServerContext } from "@modelcontextprotocol/server";
import type { CallRecorder } from "./audit";
import { toolError } from "./errors";
import { RATE_LIMIT, type RateDecision, type UserStateApi } from "./user-state";

// The per-user write limit (step 11): every tool that changes something runs
// its handler through this. The count lives in the user's own UserState
// Durable Object, so it is exact across every copy of the Worker and every
// client the user connects, and two simultaneous calls can't both take the
// last place. Read-only tools aren't counted.
//
// Use it inside recoverable(...), so a Durable Object that can't be reached
// becomes the usual "try again" tool error.
//
// A tool that asks for confirmation is called twice, and both calls count.
export function rateLimited<A, R>({ userState, call }: { userState: UserStateApi; call: Pick<CallRecorder, "note"> }, handler: (args: A, ctx: ServerContext) => Promise<R>) {
  return async (args: A, ctx: ServerContext) => {
    const decision = await userState.takeToken();
    if (!decision.ok) {
      call.note("rate_limited");
      return toolError(rateLimitMessage(decision));
    }
    return handler(args, ctx);
  };
}

// ---- Limits on requests (step 16) ---------------------------------------------
//
// The limit above counts writes. These two bound everything else one person can
// make the server do: every /mcp request, and the searches, which each spend
// Workers AI. They use Cloudflare's rate limiting binding, which is free and
// fast but counts per data centre and only approximately: right for stopping a
// runaway loop, and not for a quota that must be exact (that is the Durable
// Object's job). Keyed by company and user, from the verified token.
export interface Limiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export const REQUEST_LIMIT = { calls: 120, periodSeconds: 60 } as const;
export const SEARCH_LIMIT = { calls: 30, periodSeconds: 60 } as const;

// 429, before the MCP handler and the database are reached.
export function tooManyRequestsResponse(id: string | number | null): Response {
  return Response.json(
    { jsonrpc: "2.0", id, error: { code: -32600, message: `Too many requests: each user may make about ${REQUEST_LIMIT.calls} per minute. Nothing was done. Try again in a minute.` } },
    { status: 429, headers: { "Retry-After": String(REQUEST_LIMIT.periodSeconds) } },
  );
}

// Put in front of the two search tools.
export function searchLimited<A, R>(allowed: () => Promise<boolean>, call: Pick<CallRecorder, "note">, handler: (args: A, ctx: ServerContext) => Promise<R>) {
  return async (args: A, ctx: ServerContext) => {
    if (!(await allowed())) {
      call.note("rate_limited");
      return toolError(`Rate limit reached: each user may make about ${SEARCH_LIMIT.calls} searches per minute. Try the same search again in a minute. Other tools still work meanwhile.`);
    }
    return handler(args, ctx);
  };
}

// A recoverable refusal: it says nothing was done, and exactly when the same
// call will work.
export function rateLimitMessage(decision: Extract<RateDecision, { ok: false }>, now = Date.now()): string {
  const seconds = Math.ceil(decision.retryAfterMs / 1000);
  const at = new Date(now + decision.retryAfterMs).toISOString();
  return `Rate limit reached: each user may make at most ${decision.limit} changes (calls to tools that write) per ${decision.windowMs / 1000} seconds, and this user has used them all. Nothing was changed by this call. Try the same call again in ${seconds} second(s), at ${at} or later. Tools that only read still work meanwhile.`;
}

// For the tool descriptions.
export const RATE_LIMIT_NOTE = `Counts toward the per-user limit of ${RATE_LIMIT.calls} write-tool calls per minute.`;
