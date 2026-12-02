import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once, when the Worker starts. We pass the factory itself, not a
// server, so the handler can build a new McpServer for every request.
const handler = createMcpHandler(createServer, { route: "/mcp" });

// Export an object, because Wrangler treats a default-exported function as a
// WorkerEntrypoint class.
export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
