// `bindings` is the same env object that fetch() receives below. Importing it
// lets the handler, which is built once at module level, reach NOTES.
import { env as bindings } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once, when the Worker starts. We pass a factory, not a server, so the
// handler can build a new McpServer for every request. The factory hands each
// server the NOTES binding, so the notes always come from Workers KV.
//
// It also hands over a callback that publishes notifications/resources/list_changed
// through the handler's notify controls. `handler` is only read when a note is
// created or deleted, long after this line has run, so using it inside its own
// factory is safe. The notification reaches only clients holding a
// subscriptions/listen stream open on this same Worker instance: the notify
// bus lives in this instance's memory and is not shared between instances.
const handler = createMcpHandler(
  () => createServer(bindings.NOTES, () => handler.notify.resourcesChanged()),
  { route: "/mcp" },
);

// Export an object, because Wrangler treats a default-exported function as a
// WorkerEntrypoint class.
export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
