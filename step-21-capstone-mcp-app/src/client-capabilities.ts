import { CLIENT_CAPABILITIES_META_KEY, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";

// What the client says it supports. On 2026-07-28 every request carries the
// client's capabilities, so support is read per request and never remembered
// (the server is stateless). Moved here from step 20's src/tasks/protocol.ts
// when the Tasks extension was left out of the capstone (NOTES.md, section 6):
// the confirmations (src/confirm.ts) still need to know whether a client can
// show a form.

type Handling = Pick<ServerContext, "mcpReq">;

// The SDK hands these over as received and untyped, so only what is used here
// is read, and anything malformed counts as "not supported".
const capabilitiesSchema = z.looseObject({
  elicitation: z.looseObject({ form: z.unknown(), url: z.unknown() }).partial().optional(),
});
function clientCapabilities(ctx: Handling) {
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  return capabilitiesSchema.safeParse(envelope?.[CLIENT_CAPABILITIES_META_KEY]).data;
}

// Whether the client can show an elicitation form. An empty elicitation
// capability means form mode.
export function supportsForms(ctx: Handling): boolean {
  const elicitation = clientCapabilities(ctx)?.elicitation;
  return elicitation !== undefined && (elicitation.form !== undefined || elicitation.url === undefined);
}
