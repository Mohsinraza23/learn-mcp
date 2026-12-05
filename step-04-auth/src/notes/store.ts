import type { Identity } from "../identity";
import { note, type Note } from "./schema";

// Every note is one KV entry, under a prefix built from the caller's company
// and user:
//
//   org:<orgId>:user:<userId>:note:<noteId>
//
// The company and user come only from the verified Identity, never from tool
// input, and keys are built only in this file. So a handler can only ever
// read, list or delete keys under the caller's own prefix: another user's
// note isn't hidden by a check that could be forgotten, it is simply not
// reachable from here. Listing asks KV for this prefix only.
//
// Company first, so everything a company owns sits under org:<orgId>:, which
// is the rule every later step follows for KV keys, Durable Object names and
// logs.
export function notePrefix(identity: Identity): string {
  return `org:${identity.orgId}:user:${identity.userId}:note:`;
}

// We create IDs in lower case, and KV keys are case-sensitive, so an ID the
// model sends in upper case still finds its note.
export function noteKey(identity: Identity, id: string): string {
  return `${notePrefix(identity)}${id.toLowerCase()}`;
}

// The note ID at the end of a key that KV listed under notePrefix(identity).
export function noteIdFromKey(identity: Identity, key: string): string {
  return key.slice(notePrefix(identity).length);
}

// Reads one note and says which of three things happened. A note that exists
// but no longer matches the schema is reported, not thrown, so the model can
// still delete it.
type ReadResult =
  | { status: "found"; note: Note }
  | { status: "missing" }
  | { status: "unreadable" };

export async function readNote(notes: KVNamespace, identity: Identity, id: string): Promise<ReadResult> {
  const text = await notes.get(noteKey(identity, id), "text");
  if (text === null) return { status: "missing" };

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  const result = note.safeParse(parsed);
  if (!result.success) {
    console.error(`Note ${id} does not match the note schema`, result.error);
    return { status: "unreadable" };
  }
  return { status: "found", note: result.data };
}
