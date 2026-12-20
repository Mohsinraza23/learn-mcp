import { CLIENT_CAPABILITIES_META_KEY, MissingRequiredClientCapabilityError, ProtocolError, ProtocolErrorCode, type McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { describeError } from "../db";
import type { CallLogContext } from "../errors";

// The MCP Tasks extension (io.modelcontextprotocol/tasks, spec 2026-07-28):
// the standard way for a client to follow work that outlives one request.
// The server answers tools/call with a task handle instead of a result, and
// the client polls tasks/get, answers a question with tasks/update and stops
// the work with tasks/cancel.
//
// This file is only the protocol: which clients support it, the shapes, the
// three methods. What a task IS (a report and its Workflow run) lives in
// src/reports/tasks.ts. The SDK has no server helper for the extension yet, so
// the methods are registered as custom request handlers.
export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";

// For the server's capabilities, so server/discover advertises the extension.
export const TASKS_CAPABILITY = { extensions: { [TASKS_EXTENSION]: {} } };

export type TaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled";

export interface Task {
  taskId: string;
  status: TaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  // How long the task is kept, in ms from its creation; null means for good.
  ttlMs: number | null;
  pollIntervalMs: number;
}

// What tasks/get answers: the task, plus the one field its status calls for.
export interface DetailedTask extends Task {
  inputRequests?: Record<string, unknown>; // input_required
  result?: Record<string, unknown>; // completed: the tools/call result
  error?: { code: number; message: string }; // failed
}

// ---- What the client supports ---------------------------------------------------
//
// On 2026-07-28 every request carries the client's capabilities, so support is
// read per request and never remembered (the server is stateless). A client
// may leave the extension out of one call and send it with the next.

type Handling = Pick<ServerContext, "mcpReq">;

// The SDK hands these over as received and untyped, so only what is used here
// is read, and anything malformed counts as "not supported".
const capabilitiesSchema = z.looseObject({
  extensions: z.record(z.string(), z.unknown()).optional(),
  elicitation: z.looseObject({ form: z.unknown(), url: z.unknown() }).partial().optional(),
});
function clientCapabilities(ctx: Handling) {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  return capabilitiesSchema.safeParse(envelope?.[CLIENT_CAPABILITIES_META_KEY]).data;
}

export const supportsTasks = (ctx: Handling): boolean => clientCapabilities(ctx)?.extensions?.[TASKS_EXTENSION] !== undefined;

// Whether the client can show an elicitation form. An empty elicitation
// capability means form mode.
export function supportsForms(ctx: Handling): boolean {
  const elicitation = clientCapabilities(ctx)?.elicitation;
  return elicitation !== undefined && (elicitation.form !== undefined || elicitation.url === undefined);
}

// Whether the client can ask the person to open a link in their browser
// (URL-mode elicitation). Unlike a form, it must say so by name.
export const supportsUrls = (ctx: Handling): boolean => clientCapabilities(ctx)?.elicitation?.url !== undefined;

// ---- The three methods ------------------------------------------------------------

// One answer for a task that doesn't exist, belongs to another company, or
// belongs to a colleague the caller may not act for: the same code and text,
// so a guessed ID reveals nothing.
export const taskNotFound = () => new ProtocolError(ProtocolErrorCode.InvalidParams, "Task not found.");

export interface TaskHandlers {
  get(taskId: string): Promise<DetailedTask>;
  update(taskId: string, responses: Record<string, unknown>): Promise<void>;
  cancel(taskId: string): Promise<void>;
}

const taskParams = z.looseObject({ taskId: z.string().min(1).max(200) });

export function registerTaskMethods(server: McpServer, call: CallLogContext, handlers: TaskHandlers): void {
  const method = (name: string, work: (taskId: string, ctx: ServerContext) => Promise<Record<string, unknown>>) => {
    server.server.setRequestHandler(name, { params: taskParams }, async ({ taskId }, ctx) => {
      if (!supportsTasks(ctx)) throw new MissingRequiredClientCapabilityError({ requiredCapabilities: TASKS_CAPABILITY });
      const started = Date.now();
      // The same log line as a tool call (src/errors.ts): who, what and how it
      // went, never the answer or the result.
      const line = (outcome: string, error?: Record<string, string>) => ({
        event: "task_call",
        requestId: call.requestId,
        orgId: call.orgId,
        userId: call.userId,
        method: name,
        outcome,
        durationMs: Date.now() - started,
        ...(error ? { error } : {}),
      });
      try {
        const result = await work(taskId, ctx);
        console.log(line("ok"));
        return result;
      } catch (error) {
        if (error instanceof ProtocolError) {
          console.log(line("refused"));
          throw error;
        }
        // Only the kind of error is logged, and the client gets no detail.
        console.error(line("failed", describeError(error)));
        throw new ProtocolError(ProtocolErrorCode.InternalError, "The Stockroom server could not handle this task request. Try again in a few seconds.");
      }
    });
  };

  method("tasks/get", async (taskId) => ({ ...(await handlers.get(taskId)) }));
  // An empty result is the acknowledgement; the next tasks/get shows the effect.
  method("tasks/update", async (taskId, ctx) => {
    // The SDK lifts inputResponses out of the params and hands them over here,
    // unvalidated: they are the client's words.
    await handlers.update(taskId, ctx.mcpReq.inputResponses ?? {});
    return {};
  });
  method("tasks/cancel", async (taskId) => {
    await handlers.cancel(taskId);
    return {};
  });
}
