import { McpServer } from "@modelcontextprotocol/server";
import { registerPrompts } from "./prompts";
import { registerNoteResources } from "./resources";
import { registerCompanyTools, registerNoteTools, type ToolDeps } from "./tools";

// The handler calls this for every request, with:
// - notes: the KV namespace from the Worker's NOTES binding. Notes live there,
//   never in this server's memory.
// - identity: who is calling. The user, the company they chose when they
//   connected, and their current role. index.ts builds it from the verified
//   token and the membership table before this runs, so every tool and
//   resource handler can rely on it. None of them ever takes a user or
//   company as input.
// - onNotesChanged: called after a note is created or deleted, so the handler
//   can tell listening clients that the resource list changed. The server
//   doesn't know how notifications travel; index.ts decides that.
// - listMembers: reads a page of a company's members, for the admin tool.
//
// Each primitive lives in its own file: tools.ts, resources.ts and prompts.ts.
// This file only builds the server and registers them.
export function createServer(deps: ToolDeps): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-04",
    version: "1.0.0",
  });

  registerNoteTools(server, deps);
  registerCompanyTools(server, deps);
  registerNoteResources(server, deps);
  registerPrompts(server);

  return server;
}
