import { z } from "zod";

// A place in a company's event stream, as the opaque text clients keep.
//   v     the format's version
//   k     what it is for: "stream" (events/poll and events/subscribe, oldest
//         first) or "recent" (list_recent_events, newest first), so one can't
//         be used as the other
//   o, u  the company and user it was given to
//   s     the position (event_outbox.seq)
// Like list_orders' cursor, it isn't signed: forging one gains nothing, because
// every query is limited to the caller's own company anyway. The company and
// user in it make a mix-up fail loudly.
const shape = z.strictObject({
  v: z.literal(1),
  k: z.enum(["stream", "recent"]),
  o: z.string().min(1).max(200),
  u: z.string().min(1).max(200),
  s: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});
type Kind = z.infer<typeof shape>["k"];
interface Owner {
  orgId: string;
  userId: string;
}

export class BadEventCursorError extends Error {}

export function encodeEventCursor(owner: Owner, seq: number, kind: Kind = "stream"): string {
  const json = JSON.stringify({ v: 1, k: kind, o: owner.orgId, u: owner.userId, s: seq } satisfies z.infer<typeof shape>);
  return btoa(json).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeEventCursor(text: string, owner: Owner, kind: Kind = "stream"): number {
  let cursor;
  try {
    cursor = shape.parse(JSON.parse(atob(text.replace(/-/g, "+").replace(/_/g, "/"))));
  } catch {
    throw new BadEventCursorError("not a cursor");
  }
  if (cursor.o !== owner.orgId || cursor.u !== owner.userId || cursor.k !== kind) throw new BadEventCursorError("someone else's cursor");
  return cursor.s;
}
