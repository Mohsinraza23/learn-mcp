import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";

// ---- Errors the model can act on ------------------------------------------

// A tool error is a normal result with isError set: the model reads the text
// and can try something else. Throwing would end the call with no next step.
export function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

export function notFound(id: string) {
  return toolError(`No note with ID ${id}. Use list_notes to find valid IDs.`);
}

// The SDK turns anything a handler throws into a tool error whose text is the
// raw error message: internal details the model can't act on. So every
// handler runs inside this. It logs the real error for us (see it live with
// `npx wrangler tail`) and tells the model what to do next.
//
// Because the handler is passed through this function, TypeScript can no longer
// work out its argument type from the input schema, so each handler names its
// type (ListNotesInput and so on).
export function recoverable<A, R>(tool: string, nextStep: string, handler: (args: A) => Promise<R>) {
  return async (args: A) => {
    try {
      return await handler(args);
    } catch (error) {
      console.error(`${tool} failed`, error);
      return toolError(
        `${tool} could not finish because of a problem on the server, not in your request. ${nextStep}`,
      );
    }
  };
}

export const TRY_AGAIN =
  "This is usually temporary: try the same call again in a few seconds. If it fails again, tell the user the notes service is having a problem.";

// Resource requests fail as protocol errors, not tool results, and the SDK
// sends a thrown error's raw message to the client. So, as recoverable() does
// for tools, this keeps our own errors (such as "not found") and swaps anything
// else for -32603 with a next step, logging the real error for us.
export async function protectResource<R>(what: string, handler: () => Promise<R>): Promise<R> {
  try {
    return await handler();
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    console.error(`${what} failed`, error);
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      `${what} could not finish because of a problem on the server. This is usually temporary: try again in a few seconds.`,
    );
  }
}
