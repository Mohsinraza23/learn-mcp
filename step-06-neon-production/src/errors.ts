import { DatabaseTimeoutError, describeError } from "./db";

// ---- Errors the model can act on ------------------------------------------

// A tool error is a normal result with isError set: the model reads the text
// and can try something else. Throwing would end the call with no next step.
export function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

// The SDK turns anything a handler throws into a tool error whose text is the
// raw error message: internal details the model can't act on. So every
// handler runs inside this. It logs the real error for us (see it live with
// `npx wrangler tail`) and tells the model what to do next.
//
// Because the handler is passed through this function, TypeScript can no longer
// work out its argument type from the input schema, so each handler names its
// type (ListMembersInput and so on).
export function recoverable<A, R>(tool: string, nextStep: string, handler: (args: A) => Promise<R>) {
  return async (args: A) => {
    try {
      return await handler(args);
    } catch (error) {
      // Only what kind of error it was, never its full text: a Postgres error
      // can quote row values (its detail says which key already exists, for
      // example), and logs are read by people outside the company (19.10).
      console.error(`${tool} failed`, describeError(error));
      // A database that doesn't answer in time gets its own message, so the
      // model can tell the user exactly what happened.
      if (error instanceof DatabaseTimeoutError) {
        return toolError(
          `${tool} could not finish because the sales database did not answer in time (${error.message}) This is a problem on the server, not in your request. ${nextStep}`,
        );
      }
      return toolError(
        `${tool} could not finish because of a problem on the server, not in your request. ${nextStep}`,
      );
    }
  };
}

export const TRY_AGAIN =
  "This is usually temporary: try the same call again in a few seconds. If it fails again, tell the user the Stockroom server is having a problem.";
