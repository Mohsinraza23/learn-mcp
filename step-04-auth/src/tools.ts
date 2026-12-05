import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { notFound, recoverable, toolError, TRY_AGAIN } from "./errors";
import type { Identity } from "./identity";
import type { ListMembers } from "./members";
import {
  createNoteInput,
  deleteNoteInput,
  deleteNoteOutput,
  getNoteInput,
  listNotesInput,
  listNotesOutput,
  note,
  noteMetadata,
  type CreateNoteInput,
  type ListNotesInput,
  type Note,
  type NoteIdInput,
  type NoteSummary,
} from "./notes/schema";
import { noteIdFromKey, noteKey, notePrefix, readNote } from "./notes/store";

// Annotations tell the host what a tool can change, so it knows when to ask the
// user first. None of these tools reaches beyond this server's own stores.
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const ADDS_DATA = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false, // each call saves another note
  openWorldHint: false,
};
const DELETES_DATA = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true, // deleting the same note again changes nothing more
  openWorldHint: false,
};

// What the tool handlers below may use for one request.
export interface ToolDeps {
  // The KV namespace that holds the notes.
  notes: KVNamespace;
  // Who is calling: userId, orgId (the company chosen when they connected)
  // and their current role. Built from the verified token, never from tool
  // arguments, so a handler can trust it.
  identity: Identity;
  // Called after a note is created or deleted, so listening clients can be
  // told the resource list changed.
  onNotesChanged: () => void;
  // Reads a page of a company's members (from D1). Only list_company_members
  // uses it, and only for the caller's own company.
  listMembers: ListMembers;
}

// The four note tools.
export function registerNoteTools(server: McpServer, { notes, identity, onNotesChanged }: ToolDeps): void {
  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "Lists the signed-in user's own saved notes (never anyone else's), a page at a time, with each note's ID, title, tag and creation time but not its text. Use it to browse notes or to find a note's ID from its title, then get_note to read one note in full. Notes come back in no particular order. Does not search inside note text. A note created in the last minute may not be listed yet.",
      inputSchema: listNotesInput,
      outputSchema: listNotesOutput,
      annotations: READ_ONLY,
    },
    recoverable("list_notes", TRY_AGAIN, async ({ limit, cursor }: ListNotesInput) => {
      let page: KVNamespaceListResult<unknown>;
      try {
        page = await notes.list({ prefix: notePrefix(identity), limit, cursor });
      } catch (error) {
        // Without a cursor, a failure here is the store's, so recoverable()
        // reports it. With one, KV may have rejected the cursor itself, and we
        // can't tell which, so we give the step that fixes both.
        if (cursor === undefined) throw error;
        console.error("list_notes failed with a cursor", error);
        return toolError(
          "Could not continue the list from that cursor: it may be invalid or expired. Call list_notes without a cursor to start again from the first page.",
        );
      }

      // One unreadable entry should not hide the rest, so it is left out and
      // named, and the model can still delete it by ID.
      const summaries: NoteSummary[] = [];
      const unreadable: string[] = [];
      for (const key of page.keys) {
        const id = noteIdFromKey(identity, key.name);
        const metadata = noteMetadata.safeParse(key.metadata);
        if (metadata.success) summaries.push({ id, ...metadata.data });
        else unreadable.push(id);
      }
      if (unreadable.length > 0) {
        console.error("list_notes skipped entries with unreadable metadata", unreadable);
      }
      const nextCursor = page.list_complete ? null : page.cursor;

      const lines = summaries.map(
        (n) => `- ${n.title} [${n.tag}] (id: ${n.id}, created ${n.createdAt})`,
      );
      // KV can return a short or even empty page while more notes remain, so an
      // empty page only means "no notes" when it is also the last page.
      let text =
        summaries.length > 0
          ? `${summaries.length} note(s):\n${lines.join("\n")}`
          : nextCursor
            ? "No notes in this page."
            : cursor === undefined
              ? "No notes found."
              : "No more notes. This was the last page.";
      if (unreadable.length > 0) {
        text += `\n${unreadable.length} note(s) could not be read and were left out. They can be removed with delete_note: ${unreadable.join(", ")}.`;
      }
      if (nextCursor) text += `\nMore notes exist: call list_notes with cursor "${nextCursor}".`;

      return {
        content: [{ type: "text" as const, text }],
        structuredContent: { notes: summaries, nextCursor },
      };
    }),
  );

  server.registerTool(
    "get_note",
    {
      title: "Read a note",
      description:
        "Returns one of the signed-in user's notes in full (title, text, tag and creation time) by its ID. Use it when you have the note's ID; if you only know its title or topic, use list_notes first to find the ID.",
      inputSchema: getNoteInput,
      outputSchema: note,
      annotations: READ_ONLY,
    },
    recoverable("get_note", TRY_AGAIN, async ({ id }: NoteIdInput) => {
      const read = await readNote(notes, identity, id);
      if (read.status === "missing") return notFound(id);
      if (read.status === "unreadable") {
        return toolError(
          `Note ${id} exists but is stored in a form this server can't read, so it can't be shown. It can be removed with delete_note.`,
        );
      }

      const found = read.note;
      return {
        content: [{ type: "text" as const, text: `${found.title} [${found.tag}]\n\n${found.body}` }],
        structuredContent: found,
      };
    }),
  );

  server.registerTool(
    "create_note",
    {
      title: "Create a note",
      description:
        "Saves a new note, private to the signed-in user, with a title, text and tag, and returns it with its new ID. Each call saves a separate note, so calling it twice saves two copies. It never changes an existing note.",
      inputSchema: createNoteInput,
      outputSchema: note,
      annotations: ADDS_DATA,
    },
    // Creating is not idempotent, so a blind retry could save the note twice.
    recoverable(
      "create_note",
      "The note may or may not have been saved. Call list_notes and look for its title before trying again, so it isn't saved twice.",
      async ({ title, body, tag }: CreateNoteInput) => {
        const created: Note = {
          id: crypto.randomUUID(),
          title,
          body,
          tag,
          createdAt: new Date().toISOString(),
        };
        await notes.put(noteKey(identity, created.id), JSON.stringify(created), {
          metadata: { title, tag, createdAt: created.createdAt },
        });
        // Only after the write succeeded: there is now one more note resource.
        onNotesChanged();

        return {
          content: [{ type: "text" as const, text: `Created note "${title}" (id: ${created.id}).` }],
          structuredContent: created,
        };
      },
    ),
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently deletes one of the signed-in user's notes by its ID; a deleted note cannot be restored. Needs the exact ID: if you only know the note's title, use list_notes first to find it.",
      inputSchema: deleteNoteInput,
      outputSchema: deleteNoteOutput,
      annotations: DELETES_DATA,
    },
    // Deleting is idempotent, so the same call can simply be tried again.
    recoverable("delete_note", TRY_AGAIN, async ({ id }: NoteIdInput) => {
      const read = await readNote(notes, identity, id);
      if (read.status === "missing") return notFound(id);

      // An unreadable note can still be deleted: that is how it gets cleaned up.
      const title = read.status === "found" ? read.note.title : "(unreadable note)";
      await notes.delete(noteKey(identity, id));
      // Only after the delete succeeded: there is now one note resource fewer.
      onNotesChanged();
      return {
        content: [{ type: "text" as const, text: `Deleted note "${title}" (id: ${id}).` }],
        structuredContent: { id, title },
      };
    }),
  );
}

// ---- Company tools (admins only) --------------------------------------------

const MEMBER_LIMIT_ERROR = "limit must be a whole number from 1 to 50.";

const listMembersInput = z.object({
  limit: z
    .number({ error: MEMBER_LIMIT_ERROR })
    .int(MEMBER_LIMIT_ERROR)
    .min(1, MEMBER_LIMIT_ERROR)
    .max(50, MEMBER_LIMIT_ERROR)
    .default(25)
    .describe("How many members to return in this page, 1 to 50. Defaults to 25."),
  cursor: z
    .string({ error: "cursor must be the nextCursor text from a previous list_company_members call." })
    .regex(/^\d{1,6}$/, "cursor must be the nextCursor text from a previous list_company_members call. Leave it out to start again.")
    .optional()
    .describe("The nextCursor value from a previous list_company_members call. Leave out for the first page."),
});
type ListMembersInput = z.infer<typeof listMembersInput>;

const listMembersOutput = z.object({
  members: z
    .array(
      z.object({
        userId: z.string().describe("The member's user ID."),
        name: z.string().describe("The member's name."),
        email: z.string().describe("The member's email address."),
        role: z.enum(["owner", "admin", "member"]).describe("Their role in the company: owner, admin or member."),
        joinedAt: z.string().describe("When they joined the company."),
      }),
    )
    .describe("The members in this page, oldest membership first."),
  total: z.number().int().describe("How many members the company has in all."),
  nextCursor: z
    .string()
    .nullable()
    .describe("Pass this as cursor to get the next page, or null if this is the last page."),
});

// Tools that act on the caller's whole company rather than their own notes.
export function registerCompanyTools(server: McpServer, { identity, listMembers }: ToolDeps): void {
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "Lists the people in the signed-in user's company (the one they chose when they connected), with each person's name, email and role, a page at a time. Only owners and admins of the company may use it: for anyone else it returns an error saying so, and calling it again won't help.",
      inputSchema: listMembersInput,
      outputSchema: listMembersOutput,
      annotations: READ_ONLY,
    },
    recoverable("list_company_members", TRY_AGAIN, async ({ limit, cursor }: ListMembersInput) => {
      // The role check happens here, on every call, from the role read from
      // D1 for this request. Hiding the tool from members wouldn't be enough:
      // anyone who knows its name could still call it.
      if (!identity.isAdmin) {
        return toolError(
          "Forbidden (403): only an owner or admin of this company can list its members, and you are a member. Tell the user to ask one of their company's admins.",
        );
      }

      const offset = cursor === undefined ? 0 : Number(cursor);
      // The company comes from the verified identity, never from the input.
      const { members, total } = await listMembers(identity.orgId, { limit, offset });
      const nextOffset = offset + members.length;
      const nextCursor = members.length > 0 && nextOffset < total ? String(nextOffset) : null;

      const lines = members.map((m) => `- ${m.name} <${m.email}> (${m.role})`);
      let text =
        members.length > 0
          ? `${members.length} of ${total} member(s):\n${lines.join("\n")}`
          : offset === 0
            ? "This company has no members."
            : "No more members. This was the last page.";
      if (nextCursor) text += `\nMore members exist: call list_company_members with cursor "${nextCursor}".`;

      return {
        content: [{ type: "text" as const, text }],
        structuredContent: { members, total, nextCursor },
      };
    }),
  );
}
