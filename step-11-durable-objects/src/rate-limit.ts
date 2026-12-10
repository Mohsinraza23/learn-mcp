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
export function rateLimited<A, R>(userState: UserStateApi, handler: (args: A) => Promise<R>) {
  return async (args: A) => {
    const decision = await userState.takeToken();
    if (!decision.ok) return toolError(rateLimitMessage(decision));
    return handler(args);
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
