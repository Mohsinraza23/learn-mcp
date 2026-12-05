import {
  type McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { protectResource } from "./errors";
import type { Identity } from "./identity";
import { noteId, noteMetadata, type Note } from "./notes/schema";
import { noteIdFromKey, notePrefix, readNote } from "./notes/store";

// ---- Notes as resources ------------------------------------------------------

// Each note is also a resource at note://<id>. The app or the user picks which
// ones to attach to a chat; the tools stay for the model to use itself.
const NOTE_URI_TEMPLATE = "note://{id}";
const noteUri = (id: string) => `note://${id}`;

// The SDK's resources/list does not pass the client's cursor to our list
// callback, so it can't page. We stop at this many notes to keep the reply
// small; list_notes still pages through all of them.
const RESOURCE_LIST_CAP = 100;

// One resources/list entry per note, built from the KV metadata that
// list_notes already uses, so listing never reads the notes themselves.
async function listNoteResources(notes: KVNamespace, identity: Identity) {
  const resources: { uri: string; name: string; title: string; description: string }[] = [];
  let cursor: string | undefined;
  // KV can return a short page while more remain, so keep reading until we
  // have enough or the list is complete.
  do {
    const page = await notes.list({
      prefix: notePrefix(identity),
      limit: RESOURCE_LIST_CAP - resources.length,
      cursor,
    });
    for (const key of page.keys) {
      const metadata = noteMetadata.safeParse(key.metadata);
      // An unreadable entry is left out, as list_notes does.
      if (!metadata.success) continue;
      const { title, tag, createdAt } = metadata.data;
      resources.push({
        uri: noteUri(noteIdFromKey(identity, key.name)),
        name: title,
        title,
        description: `Tag: ${tag}. Created ${createdAt}.`,
      });
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor !== undefined && resources.length < RESOURCE_LIST_CAP);
  return resources;
}

// The text a client attaches for one note: Markdown, so it reads well both to
// a person in the host's preview and to the model.
function noteMarkdown(found: Note): string {
  return `# ${found.title}\n\nTag: ${found.tag} · Created: ${found.createdAt}\n\n${found.body}\n`;
}

// What the resource handlers below may use for one request. identity is the
// same verified caller the tools get (see ToolDeps in tools.ts).
export interface ResourceDeps {
  notes: KVNamespace;
  identity: Identity;
}

export function registerNoteResources(server: McpServer, { notes, identity }: ResourceDeps): void {
  // One template covers every note. resources/templates/list shows it, and its
  // list callback fills resources/list with one entry per note.
  server.registerResource(
    "note",
    new ResourceTemplate(NOTE_URI_TEMPLATE, {
      list: () =>
        protectResource("Listing note resources", async () => ({
          resources: await listNoteResources(notes, identity),
        })),
    }),
    {
      title: "Note",
      description:
        "One saved note (title, tag, creation time and full text) as Markdown. Attach it to give the conversation that note's content.",
      mimeType: "text/markdown",
    },
    (uri, { id }) => protectResource(`Reading ${uri.href}`, async () => {
      // A template variable can be a list in general; note://{id} has one value.
      const rawId = Array.isArray(id) ? id[0] : id;
      const parsedId = noteId.safeParse(rawId);
      // A missing note and a malformed ID are both "not found": the spec asks
      // for -32602 with the URI, never an empty contents array.
      if (!parsedId.success) {
        throw new ResourceNotFoundError(
          uri.href,
          `${uri.href} is not a note: the part after note:// must be a note ID (a UUID). List resources or call list_notes to find one.`,
        );
      }

      const read = await readNote(notes, identity, parsedId.data);
      if (read.status === "missing") {
        throw new ResourceNotFoundError(
          uri.href,
          `No note at ${uri.href}. It may have been deleted; list resources again to see the current notes.`,
        );
      }
      // The note exists, so this isn't "not found"; it's still -32602 with the
      // URI, because this URI can't be read and the client should stop asking.
      if (read.status === "unreadable") {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `The note at ${uri.href} is stored in a form this server can't read. It can be removed with delete_note.`,
          { uri: uri.href },
        );
      }

      return {
        contents: [{ uri: uri.href, mimeType: "text/markdown", text: noteMarkdown(read.note) }],
      };
    }),
  );
}
