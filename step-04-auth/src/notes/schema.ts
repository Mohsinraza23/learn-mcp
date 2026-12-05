import { z } from "zod";

// Schemas are fixed and hold no request data, so they are safe in module scope.
//
// The SDK checks every call against the input schema before our code runs, and
// returns a failure to the model as "Input validation error: ..." followed by
// each field and its message. So each message below says what was wrong and
// how to fix it, in words the model can act on.

export const TAGS = ["customer", "order", "product", "supplier", "general"] as const;
const TAG_HELP = "What the note is about: 'customer', 'order', 'product', 'supplier' or 'general'.";

const tag = z.enum(TAGS, { error: `tag must be one of: ${TAGS.join(", ")}.` }).describe(TAG_HELP);

export const noteId = z
  .uuid({
    error:
      "id must be a note ID: the UUID that list_notes or create_note returned. Call list_notes to find it.",
  })
  .describe("The note's ID, a UUID as returned by create_note or list_notes.");

// One schema for a stored note: it checks what we read back from KV and is the
// output schema the model sees.
export const note = z.object({
  id: noteId,
  title: z.string().describe("Short title of the note."),
  body: z.string().describe("Full text of the note."),
  tag,
  createdAt: z.iso.datetime().describe("When the note was created, in ISO 8601 UTC."),
});
export type Note = z.infer<typeof note>;

// list_notes returns everything except the body, so a page of results stays small.
const noteSummary = note.omit({ body: true });
export type NoteSummary = z.infer<typeof noteSummary>;

// KV keeps a small metadata object beside each key, and list() returns it.
// Storing the summary there lets list_notes answer with one KV call instead of
// one read per note. The ID is already in the key, so it is not repeated.
export const noteMetadata = noteSummary.omit({ id: true });

const LIMIT_ERROR = "limit must be a whole number from 1 to 50.";

export const listNotesInput = z.object({
  limit: z
    .number({ error: LIMIT_ERROR })
    .int(LIMIT_ERROR)
    .min(1, LIMIT_ERROR)
    .max(50, LIMIT_ERROR)
    .default(20)
    .describe("How many notes to return in this page, 1 to 50. Defaults to 20."),
  cursor: z
    .string({ error: "cursor must be the nextCursor text from a previous list_notes call." })
    .min(1, "cursor must not be empty. Leave it out to get the first page.")
    .max(2000, "cursor is too long to be a nextCursor value. Leave it out to start again.")
    .optional()
    .describe(
      "The nextCursor value from a previous list_notes call, to get the next page. Leave out for the first page.",
    ),
});

export const listNotesOutput = z.object({
  notes: z.array(noteSummary).describe("The notes in this page, without their bodies."),
  nextCursor: z
    .string()
    .nullable()
    .describe("Pass this as cursor to get the next page, or null if this is the last page."),
});

export type ListNotesInput = z.infer<typeof listNotesInput>;

export const getNoteInput = z.object({ id: noteId });

export const createNoteInput = z.object({
  title: z
    .string({ error: "title is required: a short heading for the note, as text." })
    .trim()
    .min(1, "title must not be empty.")
    .max(100, "title must be 100 characters or fewer. Move the detail into body.")
    .describe("Short title, 1 to 100 characters, e.g. 'Call back Ali Traders about late order'."),
  body: z
    .string({ error: "body is required: the full text of the note." })
    .trim()
    .min(1, "body must not be empty.")
    .max(5000, "body must be 5,000 characters or fewer. Split a longer text into several notes.")
    .describe("Full text of the note, 1 to 5,000 characters."),
  tag: tag.default("general").describe(`${TAG_HELP} Defaults to 'general'.`),
});

export type CreateNoteInput = z.infer<typeof createNoteInput>;

export const deleteNoteInput = z.object({ id: noteId });

export type NoteIdInput = z.infer<typeof deleteNoteInput>;

export const deleteNoteOutput = z.object({
  id: noteId,
  title: z.string().describe("Title of the note that was deleted."),
});
