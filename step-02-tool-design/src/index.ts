// `bindings` is the same env object that fetch() receives below. Importing it
// lets the handler, which is built once at module level, reach NOTES.
import { env as bindings } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once, when the Worker starts. We pass a factory, not a server, so the
// handler can build a new McpServer for every request. The factory hands each
// server the NOTES binding, so the notes always come from Workers KV.
const handler = createMcpHandler(() => createServer(bindings.NOTES), { route: "/mcp" });

// Export an object, because Wrangler treats a default-exported function as a
// WorkerEntrypoint class.
export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
