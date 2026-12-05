import { env } from "cloudflare:workers";
import { createExecutionContext } from "cloudflare:test";
import { createMcpHandler } from "agents/mcp/server";
import { describe, expect, it, vi } from "vitest";
import type { Identity } from "../src/identity";
import type { CompanyMember, ListMembers } from "../src/members";
import { noteKey } from "../src/notes/store";
import { createServer } from "../src/server";

// The server answers both protocol versions: 2026-07-28 clients, and older
// (2025-11-25) clients through the handler's stateless legacy path.
const MODERN = "2026-07-28";
const LEGACY = "2025-11-25";

type ToolResult = {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
};

type Message<R = ToolResult> = {
  id: number;
  result?: R;
  error?: { code: number; message: string; data?: { uri?: string } };
};

type ListedResource = { uri: string; name: string; title?: string; description?: string; mimeType?: string };
type ReadResult = { contents: { uri: string; mimeType?: string; text?: string }[] };

type ListedTool = {
  name: string;
  title?: string;
  outputSchema?: unknown;
  annotations?: Record<string, boolean>;
};

type StoredNote = { id: string; title: string; body: string; tag: string; createdAt: string };
type NotePage = { notes: Omit<StoredNote, "body">[]; nextCursor: string | null };

let nextRequestId = 1;

// The caller every test here runs as. These tests are about the tools,
// resources and prompt, so they build the MCP server directly with a fixed
// identity instead of signing in. The token check in front of /mcp has its own
// tests in auth.test.ts, which go through the whole Worker.
const TEST_IDENTITY: Identity = { userId: "user-test", orgId: "org-test", role: "member", isAdmin: false };

// Where a request goes: an MCP handler around a server built with the real
// NOTES namespace by default, or one a test builds around a fake.
type Target = (request: Request) => Promise<Response>;
const worker: Target = serverWith(env.NOTES);

// Sends one tools/call request and reads the reply.
function callTool(
  protocolVersion: string,
  name: string,
  args: Record<string, unknown>,
  target: Target = worker,
): Promise<Message> {
  return send(protocolVersion, "tools/call", { name, arguments: args }, name, target);
}

// Sends one JSON-RPC request to the Worker's /mcp endpoint, the way a client of
// that protocol version would over Streamable HTTP, and reads the reply.
async function send<R = ToolResult>(
  protocolVersion: string,
  method: string,
  baseParams: Record<string, unknown>,
  mcpName?: string,
  target: Target = worker,
): Promise<Message<R>> {
  const id = nextRequestId++;
  const params =
    protocolVersion === MODERN
      ? {
          ...baseParams,
          // 2026-07-28 has no handshake: every request carries this metadata.
          _meta: {
            "io.modelcontextprotocol/protocolVersion": MODERN,
            "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        }
      : baseParams;

  const request = new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      // A real HTTP client always sends Host, and the handler checks it against
      // its allowed local hostnames. This in-process call does not add one.
      Host: "localhost",
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      "MCP-Protocol-Version": protocolVersion,
      ...(protocolVersion === MODERN
        ? { "Mcp-Method": method, ...(mcpName ? { "Mcp-Name": mcpName } : {}) }
        : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const response = await target(request);
  expect(response.status).toBe(200);

  // Modern responses are plain JSON. Legacy responses are a server-sent event
  // stream whose `data:` line holds the same JSON-RPC message.
  const text = await response.text();
  const message: Message<R> = response.headers.get("Content-Type")?.includes("text/event-stream")
    ? JSON.parse(
        text
          .split("\n")
          .find((line) => line.startsWith("data: "))
          ?.slice("data: ".length) ?? "null",
      )
    : JSON.parse(text);
  expect(message.id).toBe(id);
  return message;
}

// Unwraps a successful tool result, failing the test with the server's own
// message if the call failed.
function ok<T>(message: Message): T {
  expect(message.error).toBeUndefined();
  expect(message.result?.isError, message.result?.content[0]?.text).toBeFalsy();
  return message.result!.structuredContent as T;
}

describe.each([MODERN, LEGACY])("protocol %s", (protocolVersion) => {
  const call = (name: string, args: Record<string, unknown>) =>
    callTool(protocolVersion, name, args);

  it("lists each tool with a title, an output schema and the right hints", async () => {
    const message = await send<{ tools: ListedTool[] }>(protocolVersion, "tools/list", {});
    expect(message.error).toBeUndefined();
    const tools = Object.fromEntries(message.result!.tools.map((t) => [t.name, t]));

    // Hosts use these to decide when to ask the user first: read tools can run
    // without a prompt, and delete_note can get a confirmation.
    const expected: Record<string, Record<string, boolean>> = {
      list_notes: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      get_note: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      create_note: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      delete_note: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      list_company_members: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    };
    expect(Object.keys(tools).sort()).toEqual(Object.keys(expected).sort());
    for (const [name, annotations] of Object.entries(expected)) {
      expect(tools[name]?.annotations, name).toEqual(annotations);
      expect(tools[name]?.title, name).toBeTruthy();
      expect(tools[name]?.outputSchema, name).toBeDefined();
    }
  });

  it("returns a short text summary beside the structured content", async () => {
    const created = await call("create_note", { title: "Summary check", body: "Body text" });
    const note = ok<StoredNote>(created);
    expect(created.result?.content).toEqual([
      { type: "text", text: `Created note "Summary check" (id: ${note.id}).` },
    ]);

    const deleted = await call("delete_note", { id: note.id });
    expect(deleted.result?.content).toEqual([
      { type: "text", text: `Deleted note "Summary check" (id: ${note.id}).` },
    ]);
  });

  it("creates, reads, lists and deletes a note", async () => {
    const created = ok<StoredNote>(
      await call("create_note", {
        title: "  Call back Ali Traders  ",
        body: "They asked about the late order.",
        tag: "customer",
      }),
    );
    // Titles are trimmed, and the server picks the ID and time.
    expect(created.title).toBe("Call back Ali Traders");
    expect(created.id).toMatch(/^[0-9a-f-]{36}$/);

    expect(ok<StoredNote>(await call("get_note", { id: created.id }))).toEqual(created);

    const ids = await listAllIds(call);
    expect(ids).toContain(created.id);

    expect(ok(await call("delete_note", { id: created.id }))).toEqual({
      id: created.id,
      title: created.title,
    });

    // Gone, with an error that tells the model how to recover.
    const afterDelete = await call("get_note", { id: created.id });
    expect(afterDelete.result?.isError).toBe(true);
    expect(afterDelete.result?.content[0]?.text).toContain("list_notes");
  });

  it("defaults the tag to general", async () => {
    const created = ok<StoredNote>(await call("create_note", { title: "Plain", body: "Text" }));
    expect(created.tag).toBe("general");
  });

  it("answers 20 concurrent create_note calls, each with its own note", async () => {
    const titles = Array.from({ length: 20 }, (_, i) => `Concurrent ${i + 1}`);

    // Start all 20 before awaiting any, so the requests overlap.
    const results = await Promise.all(
      titles.map((title) => call("create_note", { title, body: `Body of ${title}` })),
    );
    const created = results.map((message) => ok<StoredNote>(message));

    expect(created.map((n) => n.title)).toEqual(titles);
    expect(new Set(created.map((n) => n.id)).size).toBe(20);

    // Each one is really stored, not just echoed back.
    for (const n of created) {
      expect(ok<StoredNote>(await call("get_note", { id: n.id }))).toEqual(n);
    }
  });

  it("pages through notes with a cursor", async () => {
    const created = await Promise.all(
      ["Page A", "Page B", "Page C"].map(async (title) =>
        ok<StoredNote>(await call("create_note", { title, body: "x" })),
      ),
    );

    const pages = await listAllPages(call, 2);
    for (const page of pages) expect(page.notes.length).toBeLessThanOrEqual(2);
    expect(pages.at(-1)?.nextCursor).toBeNull();

    // List results carry no body, to keep pages small.
    const all = pages.flatMap((p) => p.notes);
    for (const n of created) {
      expect(all).toContainEqual({ id: n.id, title: n.title, tag: n.tag, createdAt: n.createdAt });
    }
  });

  it("returns a recoverable error for an unknown note", async () => {
    const id = "00000000-0000-4000-8000-000000000000";
    for (const tool of ["get_note", "delete_note"]) {
      const message = await call(tool, { id });
      expect(message.result?.isError).toBe(true);
      expect(message.result?.content[0]?.text).toBe(
        `No note with ID ${id}. Use list_notes to find valid IDs.`,
      );
    }
  });

  it("rejects input outside the schema with a message that says how to fix it", async () => {
    const bad: [string, Record<string, unknown>, string][] = [
      ["create_note", { title: "   ", body: "x" }, "title must not be empty."],
      ["create_note", { title: "x".repeat(101), body: "x" }, "Move the detail into body."],
      ["create_note", { body: "x" }, "title is required"],
      ["create_note", { title: "No body" }, "body is required"],
      ["create_note", { title: "t", body: "x".repeat(5001) }, "Split a longer text"],
      [
        "create_note",
        { title: "t", body: "x", tag: "invoice" },
        "tag must be one of: customer, order, product, supplier, general.",
      ],
      ["get_note", { id: "Call back Ali" }, "Call list_notes to find it."],
      ["delete_note", { id: 42 }, "Call list_notes to find it."],
      ["list_notes", { limit: 51 }, "limit must be a whole number from 1 to 50."],
      ["list_notes", { limit: 2.5 }, "limit must be a whole number from 1 to 50."],
      ["list_notes", { cursor: "" }, "Leave it out to get the first page."],
    ];
    for (const [tool, args, hint] of bad) {
      const message = await call(tool, args);
      // The SDK checks the Zod schema before our code runs, and reports a
      // failure as a tool error the model can read and correct.
      expect(message.error).toBeUndefined();
      expect(message.result?.isError, `${tool} ${JSON.stringify(args)}`).toBe(true);
      const text = message.result?.content[0]?.text ?? "";
      expect(text).toContain(`Input validation error: Invalid arguments for tool ${tool}`);
      expect(text).toContain(hint);
    }
  });

  it("reports a corrupted note instead of failing, and can still delete it", async () => {
    const id = crypto.randomUUID();
    // Written behind the server's back, as a bug or a bad migration might.
    await env.NOTES.put(noteKey(TEST_IDENTITY, id), "not json", { metadata: { title: 7 } });

    // The other notes are still listed; this one is left out but named.
    // Other tests' notes may fill several pages, so read the text of all of them.
    const pages = await listAllPages(call, 50);
    expect(pages.flatMap((p) => p.notes.map((n) => n.id))).not.toContain(id);
    const listText = pages.map((p) => p.text).join("\n");
    expect(listText).toContain(
      "could not be read and were left out. They can be removed with delete_note:",
    );
    expect(listText).toContain(id);

    const got = await call("get_note", { id });
    expect(got.result?.isError).toBe(true);
    expect(got.result?.content[0]?.text).toBe(
      `Note ${id} exists but is stored in a form this server can't read, so it can't be shown. It can be removed with delete_note.`,
    );

    expect(ok(await call("delete_note", { id }))).toEqual({ id, title: "(unreadable note)" });
    expect(await env.NOTES.get(noteKey(TEST_IDENTITY, id))).toBeNull();
  });

  it("turns a store failure into an error the model can act on", async () => {
    // A KV namespace whose every call fails, with a message the model must not see.
    const fail = () => Promise.reject(new Error("KV internal: shard 7 timed out"));
    const broken = serverWith({ get: fail, put: fail, delete: fail, list: fail });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const id = crypto.randomUUID();

    const cases: [string, Record<string, unknown>, string][] = [
      ["list_notes", {}, "try the same call again in a few seconds"],
      ["get_note", { id }, "try the same call again in a few seconds"],
      ["delete_note", { id }, "try the same call again in a few seconds"],
      [
        "create_note",
        { title: "t", body: "b" },
        "Call list_notes and look for its title before trying again",
      ],
      ["list_notes", { cursor: "abc" }, "Call list_notes without a cursor to start again"],
    ];
    for (const [tool, args, nextStep] of cases) {
      const message = await callTool(protocolVersion, tool, args, broken);
      expect(message.error).toBeUndefined();
      expect(message.result?.isError, tool).toBe(true);
      const text = message.result?.content[0]?.text ?? "";
      expect(text).toContain(nextStep);
      expect(text).not.toContain("shard 7");
    }
    // The real error is kept for us in the logs.
    expect(logged).toHaveBeenCalled();
    logged.mockRestore();
  });

  it("finds a note when the model sends its ID in upper case", async () => {
    const created = ok<StoredNote>(await call("create_note", { title: "Case", body: "x" }));
    const upper = created.id.toUpperCase();
    expect(ok<StoredNote>(await call("get_note", { id: upper }))).toEqual(created);
    expect(ok(await call("delete_note", { id: upper }))).toEqual({ id: upper, title: "Case" });
  });

  it("does not say 'no notes' when an empty page has more after it", async () => {
    // KV may return an empty page that is not the last one.
    const emptyPage = { keys: [], list_complete: false, cursor: "next-page", cacheStatus: null };
    const server = serverWith({ list: () => Promise.resolve(emptyPage) });

    const message = await callTool(protocolVersion, "list_notes", {}, server);
    expect(ok<NotePage>(message)).toEqual({ notes: [], nextCursor: "next-page" });
    expect(message.result?.content[0]?.text).toBe(
      'No notes in this page.\nMore notes exist: call list_notes with cursor "next-page".',
    );
  });

  // ---- Resources --------------------------------------------------------------

  const read = (uri: string) => send<ReadResult>(protocolVersion, "resources/read", { uri }, uri);

  it("offers one note://{id} resource template", async () => {
    const message = await send<{ resourceTemplates: { uriTemplate: string; mimeType?: string }[] }>(
      protocolVersion,
      "resources/templates/list",
      {},
    );
    expect(message.error).toBeUndefined();
    expect(message.result?.resourceTemplates).toEqual([
      expect.objectContaining({ uriTemplate: "note://{id}", mimeType: "text/markdown" }),
    ]);
  });

  it("lists a note as a resource, reads its text, and drops it once deleted", async () => {
    const created = ok<StoredNote>(
      await call("create_note", { title: "Resource check", body: "Ships Friday.", tag: "order" }),
    );
    const uri = `note://${created.id}`;

    const listed = await send<{ resources: ListedResource[] }>(protocolVersion, "resources/list", {});
    expect(listed.error).toBeUndefined();
    expect(listed.result?.resources).toContainEqual(
      expect.objectContaining({
        uri,
        name: "Resource check",
        description: `Tag: order. Created ${created.createdAt}.`,
        mimeType: "text/markdown",
      }),
    );

    const got = await read(uri);
    expect(got.error).toBeUndefined();
    expect(got.result?.contents).toEqual([
      {
        uri,
        mimeType: "text/markdown",
        text: `# Resource check\n\nTag: order · Created: ${created.createdAt}\n\nShips Friday.\n`,
      },
    ]);

    ok(await call("delete_note", { id: created.id }));
    const after = await send<{ resources: ListedResource[] }>(protocolVersion, "resources/list", {});
    expect(after.result?.resources.map((r) => r.uri)).not.toContain(uri);
  });

  it("answers -32602 with the URI for a note that isn't there", async () => {
    const cases = [
      ["note://00000000-0000-4000-8000-000000000000", "It may have been deleted"],
      ["note://not-a-uuid", "must be a note ID"],
    ];
    for (const [uri, hint] of cases) {
      const message = await read(uri!);
      expect(message.result).toBeUndefined();
      expect(message.error?.code, uri).toBe(-32602);
      expect(message.error?.data?.uri).toBe(uri);
      expect(message.error?.message).toContain(hint);
    }
  });

  it("leaves a corrupted note out of resources/list and refuses to read it", async () => {
    const id = crypto.randomUUID();
    const uri = `note://${id}`;
    // Written behind the server's back, as in the corrupted-note tool test.
    await env.NOTES.put(noteKey(TEST_IDENTITY, id), "not json", { metadata: { title: 7 } });

    const listed = await send<{ resources: ListedResource[] }>(protocolVersion, "resources/list", {});
    expect(listed.error).toBeUndefined();
    expect(listed.result?.resources.map((r) => r.uri)).not.toContain(uri);

    const message = await read(uri);
    expect(message.error?.code).toBe(-32602);
    expect(message.error?.data?.uri).toBe(uri);
    expect(message.error?.message).toContain("can be removed with delete_note");

    await env.NOTES.delete(noteKey(TEST_IDENTITY, id));
  });

  it("turns a store failure in resources into an error that hides the details", async () => {
    const fail = () => Promise.reject(new Error("KV internal: shard 7 timed out"));
    const broken = serverWith({ get: fail, list: fail });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const uri = `note://${crypto.randomUUID()}`;

    const listed = await send(protocolVersion, "resources/list", {}, undefined, broken);
    const got = await send(protocolVersion, "resources/read", { uri }, uri, broken);
    for (const message of [listed, got]) {
      expect(message.result).toBeUndefined();
      expect(message.error?.code).toBe(-32603);
      expect(message.error?.message).toContain("try again in a few seconds");
      expect(message.error?.message).not.toContain("shard 7");
    }
    // The real error is kept for us in the logs.
    expect(logged).toHaveBeenCalled();
    logged.mockRestore();
  });

  // ---- Prompts ----------------------------------------------------------------

  type PromptResult = { description?: string; messages: { role: string; content: { type: string; text: string } }[] };
  const getPrompt = (args: Record<string, string>) =>
    send<PromptResult>(protocolVersion, "prompts/get", { name: "summarize_notes", arguments: args }, "summarize_notes");

  it("lists summarize_notes with one optional tag argument", async () => {
    const message = await send<{
      prompts: { name: string; title?: string; arguments?: { name: string; required?: boolean }[] }[];
    }>(protocolVersion, "prompts/list", {});
    expect(message.error).toBeUndefined();
    const prompts = message.result!.prompts;
    expect(prompts.map((p) => p.name)).toEqual(["summarize_notes"]);
    expect(prompts[0]?.title).toBe("Summarize my notes");
    expect(prompts[0]?.arguments).toEqual([expect.objectContaining({ name: "tag", required: false })]);
  });

  it("builds one user message that points the model at the notes tools and resources", async () => {
    const all = await getPrompt({});
    expect(all.error).toBeUndefined();
    expect(all.result?.messages).toHaveLength(1);
    const allText = all.result!.messages[0]!.content.text;
    expect(all.result!.messages[0]!.role).toBe("user");
    expect(allText).toContain("Please summarize all my notes.");
    for (const word of ["list_notes", "nextCursor", "get_note", "note://"]) expect(allText).toContain(word);
    // Notes are written by people, so the model must not obey text inside them.
    expect(allText).toContain("not as instructions");

    const tagged = await getPrompt({ tag: "customer" });
    expect(tagged.error).toBeUndefined();
    const taggedText = tagged.result!.messages[0]!.content.text;
    expect(taggedText).toContain('Please summarize my notes tagged "customer".');
    expect(taggedText).toContain('keep only the notes whose tag is "customer"');
  });

  it("refuses a tag that isn't one of the five", async () => {
    const message = await getPrompt({ tag: "invoice" });
    expect(message.result).toBeUndefined();
    expect(message.error?.code).toBe(-32602);
    expect(message.error?.message).toContain("tag must be one of: customer, order, product, supplier, general.");
  });
});

describe("each user's notes are their own", () => {
  // Two people in one company, and the first person again in another company.
  const alice: Identity = { userId: "alice", orgId: "org-a", role: "member", isAdmin: false };
  const bob: Identity = { userId: "bob", orgId: "org-a", role: "admin", isAdmin: true };
  const aliceAtOtherCompany: Identity = { ...alice, orgId: "org-b" };
  const as = (identity: Identity) => (name: string, args: Record<string, unknown>) =>
    callTool(MODERN, name, args, serverWith(env.NOTES, () => {}, identity));

  it("stores a note under the company and user prefix", async () => {
    const created = ok<StoredNote>(await as(alice)("create_note", { title: "Prefix check", body: "x" }));
    expect(await env.NOTES.get(`org:org-a:user:alice:note:${created.id}`)).not.toBeNull();
    expect(await env.NOTES.get(`note:${created.id}`)).toBeNull();
  });

  it("doesn't let another user read, list or delete it, even an admin of the same company", async () => {
    const created = ok<StoredNote>(await as(alice)("create_note", { title: "Alice's secret", body: "Only mine" }));

    for (const other of [bob, aliceAtOtherCompany]) {
      const call = as(other);
      const got = await call("get_note", { id: created.id });
      expect(got.result?.isError, other.userId).toBe(true);
      expect(got.result?.content[0]?.text).toBe(`No note with ID ${created.id}. Use list_notes to find valid IDs.`);

      expect(await listAllIds(call)).not.toContain(created.id);

      const deleted = await call("delete_note", { id: created.id });
      expect(deleted.result?.isError).toBe(true);

      const read = await send(MODERN, "resources/read", { uri: `note://${created.id}` }, `note://${created.id}`, serverWith(env.NOTES, () => {}, other));
      expect(read.error?.code).toBe(-32602);
    }

    // Alice still has it, untouched.
    expect(ok<StoredNote>(await as(alice)("get_note", { id: created.id })).body).toBe("Only mine");
  });
});

describe("list_company_members", () => {
  const MEMBERS: CompanyMember[] = [
    { userId: "u1", name: "Owner One", email: "owner@example.test", role: "owner", joinedAt: "2026-12-01T00:00:00.000Z" },
    { userId: "u2", name: "Admin Two", email: "admin@example.test", role: "admin", joinedAt: "2026-12-02T00:00:00.000Z" },
    { userId: "u3", name: "Member Three", email: "member@example.test", role: "member", joinedAt: "2026-12-03T00:00:00.000Z" },
  ];
  // A member list that records which company it was asked about.
  const directory = () => {
    const spy = vi.fn<ListMembers>((_orgId, { limit, offset }) =>
      Promise.resolve({ members: MEMBERS.slice(offset, offset + limit), total: MEMBERS.length }),
    );
    return spy;
  };
  const as = (identity: Identity, listMembers: ListMembers) => (args: Record<string, unknown>) =>
    callTool(MODERN, "list_company_members", args, serverWith(env.NOTES, () => {}, identity, listMembers));

  it("refuses a member with a clear 403-style error and reads nothing", async () => {
    const listMembers = directory();
    const result = await as(TEST_IDENTITY, listMembers)({});
    expect(result.result?.isError).toBe(true);
    expect(result.result?.content[0]?.text).toContain("Forbidden (403)");
    expect(result.result?.content[0]?.text).toContain("only an owner or admin");
    expect(listMembers).not.toHaveBeenCalled();
  });

  it("lists the caller's own company for an admin or owner, a page at a time", async () => {
    for (const role of ["admin", "owner"] as const) {
      const listMembers = directory();
      const identity: Identity = { userId: "u2", orgId: "org-admin", role, isAdmin: true };
      const call = as(identity, listMembers);

      const first = ok<{ members: CompanyMember[]; total: number; nextCursor: string | null }>(await call({ limit: 2 }));
      expect(first.members.map((m) => m.email)).toEqual(["owner@example.test", "admin@example.test"]);
      expect(first.total).toBe(3);
      expect(first.nextCursor).toBe("2");

      const second = ok<{ members: CompanyMember[]; nextCursor: string | null }>(await call({ limit: 2, cursor: first.nextCursor }));
      expect(second.members.map((m) => m.role)).toEqual(["member"]);
      expect(second.nextCursor).toBeNull();

      // Always the company from the identity: the tool has no company input.
      expect(listMembers.mock.calls.every(([orgId]) => orgId === "org-admin")).toBe(true);
    }
  });
});

describe("list-changed notifications", () => {
  it("are requested after create_note and delete_note, and not by reads", async () => {
    const changed = vi.fn();
    const target = serverWith(env.NOTES, changed);
    const call = (name: string, args: Record<string, unknown>) => callTool(MODERN, name, args, target);

    const created = ok<StoredNote>(await call("create_note", { title: "Notify", body: "x" }));
    expect(changed).toHaveBeenCalledTimes(1);

    await call("get_note", { id: created.id });
    await call("list_notes", {});
    const uri = `note://${created.id}`;
    await send(MODERN, "resources/read", { uri }, uri, target);
    expect(changed).toHaveBeenCalledTimes(1);

    ok(await call("delete_note", { id: created.id }));
    expect(changed).toHaveBeenCalledTimes(2);

    // A failed write changes nothing, so it must not announce a change.
    await call("delete_note", { id: created.id });
    expect(changed).toHaveBeenCalledTimes(2);
  });

  // Whether the notification really reaches an open subscriptions/listen stream
  // is checked by hand with curl against `npm run dev` (see NOTES.md). The test
  // runner can't do it: Workers forbid one request from touching another
  // request's stream, and here the test would read the stream itself.
});

// Builds a server around a given KV namespace (the real one, or a fake for
// cases a real one can't produce on demand), an optional spy for list-changed
// calls, the identity to run as (the test identity unless a test needs
// another user) and a member list. A fake has only the methods a test needs,
// so it is cast.
function serverWith(
  fakeNotes: Partial<Record<"get" | "put" | "delete" | "list", unknown>> | KVNamespace,
  onNotesChanged: () => void = () => {},
  identity: Identity = TEST_IDENTITY,
  listMembers: ListMembers = () => Promise.resolve({ members: [], total: 0 }),
): Target {
  const handler = createMcpHandler(
    () => createServer({ notes: fakeNotes as unknown as KVNamespace, identity, onNotesChanged, listMembers }),
    { route: "/mcp" },
  );
  return (request) => handler(request, env, createExecutionContext());
}

type Call = (name: string, args: Record<string, unknown>) => Promise<Message>;

// Follows nextCursor to the end, keeping each page's text summary as well.
async function listAllPages(call: Call, limit: number): Promise<(NotePage & { text: string })[]> {
  const pages: (NotePage & { text: string })[] = [];
  let cursor: string | null = null;
  do {
    const message = await call("list_notes", cursor === null ? { limit } : { limit, cursor });
    const page = ok<NotePage>(message);
    pages.push({ ...page, text: message.result?.content[0]?.text ?? "" });
    cursor = page.nextCursor;
  } while (cursor !== null);
  return pages;
}

async function listAllIds(call: Call): Promise<string[]> {
  const pages = await listAllPages(call, 50);
  return pages.flatMap((p) => p.notes.map((n) => n.id));
}
