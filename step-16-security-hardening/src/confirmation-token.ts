import { z } from "zod";

// The argument of every tool that asks before it acts (src/confirm.ts). On its
// own here so src/sales/schema.ts, whose types the widgets share, doesn't
// bring the server's code with it.
export const confirmationToken = z
  .string({ error: "confirmation_token must be the text this tool returned when it asked for confirmation." })
  .min(1)
  .max(2_000, "confirmation_token is not one this tool gave out.")
  .optional()
  .describe(
    "Leave out on the first call. Some apps can't show the user a form; there, the first call changes nothing and returns a summary and a confirmation_token. Show the user the summary, and only after they say yes, repeat the same call with the token. Never fill it in without asking them.",
  );
