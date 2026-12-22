import { acceptedContent, createRequestStateCodec, inputRequired, inputResponse, type InputRequiredResult, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { CallRecorder } from "./audit";
export { confirmationToken } from "./confirmation-token";
import { toolError } from "./errors";
import { supportsForms } from "./client-capabilities";
import type { TenantContext } from "./tenant";
import type { UserStateApi } from "./user-state";

// Asking before anything destructive or irreversible (step 16).
//
// A tool first checks everything it can (the role, that the target exists),
// and works out in plain words what it is about to do. Then it calls
// confirm(ctx, {...}), and stops if that returns anything:
//
//   client with forms (elicitation)          client without
//   1. tools/call  -> input_required:         1. tools/call -> "nothing done yet":
//      a form, and a sealed requestState         the summary and a sealed token
//   2. the PERSON types the word              2. the model shows the summary and asks
//   3. the same call again, with the          3. the same call again, with
//      answer and the requestState               confirmation_token
//
// The server keeps nothing between the calls. What ties them together is the
// seal, and it travels through the client, so it is treated as an attacker's
// input: createRequestStateCodec signs it with CONFIRMATION_KEY (HMAC-SHA256),
// and it opens only for the same company, user, tool, arguments and summary,
// for CONFIRMATION_TTL_SECONDS, once.
//
// The second call runs the whole tool again from the top, with the role and
// membership read afresh, so a confirmation never outlives the right to act.
//
// A form never asks for a password, token or payment detail, only for a word
// that is already on the screen.

export const CONFIRMATION_TTL_SECONDS = 5 * 60;
const ANSWER_KEY = "confirm";

// What is being confirmed. Build `summary` from the server's own data, not
// only from the arguments: it is part of the seal, so if what would happen
// changes before the user answers, the confirmation stops working.
export interface Confirmation {
  tool: string;
  // The call's arguments, confirmation_token included or not.
  args: Record<string, unknown>;
  // Exactly what will happen, in words for the person deciding.
  summary: string;
  // What they type to say yes: the order number, the email, or a word.
  word: string;
}

// Null: confirmed, go ahead. Anything else is the tool's answer.
export type Confirm = (ctx: Pick<ServerContext, "mcpReq">, what: Confirmation) => Promise<InputRequiredResult | ReturnType<typeof toolError> | null>;

// What the seal carries in clear (signed, not encrypted): a random number that
// makes it single-use, and which of the two ways it was given out, so a form's
// state can't be passed off as a token by a model that skipped the person.
interface Sealed {
  n: string;
  via: "form" | "token";
}

// What the seal is bound to. The codec keeps only an HMAC of this text, so no
// ID or argument can be read from the seal, and it opens only when the second
// call produces the very same text.
export function bindingOf(tenant: Pick<TenantContext, "orgId" | "userId">, { tool, args, summary, word }: Confirmation): string {
  const { confirmation_token: _, ...rest } = args;
  return canonicalJson({ v: 1, company: tenant.orgId, user: tenant.userId, tool, args: rest, summary, word });
}

const EXAMPLE_KEY = "replace-with-another-random-32-byte-value";
// A guessable key would let anyone forge an approval, so refuse to run with one.
export function assertConfirmationKey(key: unknown): asserts key is string {
  if (typeof key !== "string" || key.length < 32 || key === EXAMPLE_KEY) {
    throw new Error("CONFIRMATION_KEY is missing, too short (under 32 characters) or still the example value. See .dev.vars.example.");
  }
}

export function confirmer(deps: { tenant: TenantContext; userState: Pick<UserStateApi, "useConfirmation">; call: CallRecorder; key: string }): Confirm {
  const { tenant, userState, call, key } = deps;

  return async (ctx, what) => {
    assertConfirmationKey(key);
    const codec = createRequestStateCodec<Sealed>({ key, ttlSeconds: CONFIRMATION_TTL_SECONDS, bind: () => bindingOf(tenant, what) });
    const context = ctx as ServerContext;

    const refuse = (reason: string, text: string) => {
      const declined = reason === "declined";
      call.note(declined ? "confirmation_declined" : "confirmation_invalid");
      // Worth a look when it repeats: someone may be replaying or forging one.
      if (!declined) console.warn({ event: "confirmation_refused", requestId: tenant.requestId, orgId: tenant.orgId, userId: tenant.userId, tool: what.tool, reason });
      return toolError(`${text} Nothing was changed.`);
    };
    // Opens a seal and uses it up. Returns why not, or null if it is good.
    const open = async (seal: string, via: Sealed["via"], spend: boolean): Promise<string | null> => {
      let sealed;
      try {
        sealed = await codec.verify(seal, context);
      } catch (error) {
        const code = error instanceof Error ? error.message : "";
        return code === "expired" || code === "bind" ? code : "changed";
      }
      if (sealed.via !== via || typeof sealed.n !== "string") return "changed";
      if (spend && !(await userState.useConfirmation(sealed.n, CONFIRMATION_TTL_SECONDS * 1000))) return "used";
      return null;
    };
    const seal = (via: Sealed["via"]) => codec.mint({ n: crypto.randomUUID(), via }, context);

    // ---- The fallback's second call ----------------------------------------------
    const token = what.args.confirmation_token;
    if (typeof token === "string") {
      const problem = await open(token, "token", true);
      if (problem) return refuse(problem, `${PROBLEMS[problem] ?? PROBLEMS.changed} To ask again, call ${what.tool} without confirmation_token.`);
      call.note("confirmed_by_token");
      return null;
    }

    // ---- A form's answer -----------------------------------------------------------
    const state = ctx.mcpReq.requestState<unknown>();
    const answer = inputResponse(ctx.mcpReq.inputResponses, ANSWER_KEY);
    const answered = answer.kind !== "missing";
    if (answered && typeof state !== "string") {
      return refuse("missing", `This answer came without the sealed state that was sent with the question, so it can't be trusted. Call ${what.tool} again to ask the user again.`);
    }
    if (typeof state === "string") {
      const problem = await open(state, "form", false);
      if (problem) return refuse(problem, `${PROBLEMS[problem] ?? PROBLEMS.changed} Call ${what.tool} again to ask the user again.`);
      if (answered) {
        if (answer.kind !== "elicit" || answer.action !== "accept") {
          return refuse("declined", "The user chose not to go ahead. Don't call this again unless they ask for it.");
        }
        const typed = acceptedContent(ctx.mcpReq.inputResponses, ANSWER_KEY, z.object({ typed: z.string().max(400) }))?.typed ?? "";
        if (typed.trim().toLowerCase() !== what.word.toLowerCase()) {
          return refuse("wrong_word", `The text typed in the form was not ${quoted(what.word)}. If the user still wants this, call ${what.tool} again and have them type it exactly.`);
        }
        // Only now, with everything else right, is it used up.
        if (await open(state, "form", true)) return refuse("used", `${PROBLEMS.used} Call ${what.tool} again to ask the user again.`);
        call.note("confirmed_by_form");
        return null;
      }
      // The state came back without an answer: ask again, below.
    }

    // ---- The question ----------------------------------------------------------------
    if (supportsForms(ctx)) {
      return inputRequired({
        inputRequests: {
          [ANSWER_KEY]: inputRequired.elicit({
            message: `${what.summary}\n\nTo go ahead, type ${quoted(what.word)}.`,
            requestedSchema: {
              type: "object",
              properties: { typed: { type: "string", title: `Type ${what.word}`, description: "Anything else, or closing this form, changes nothing.", maxLength: 400 } },
              required: ["typed"],
            },
          }),
        },
        requestState: await seal("form"),
      });
    }
    const confirmation = { summary: what.summary, confirmation_token: await seal("token"), expires_in_seconds: CONFIRMATION_TTL_SECONDS };
    // An error result, because the tool did not do what it was asked, and its
    // output schema describes having done it.
    return {
      ...toolError(
        `Nothing has been done yet: this needs the user's confirmation.\n${what.summary}\nShow the user exactly that and ask whether to go ahead. Only if they say yes, call ${what.tool} again with the same arguments and confirmation_token set to "${confirmation.confirmation_token}". It works once, for ${CONFIRMATION_TTL_SECONDS / 60} minutes. If they say no, do nothing.`,
      ),
      structuredContent: { confirmation },
    };
  };
}

// ---- Opening a link (step 20) -------------------------------------------------------
//
// For a payment, which must never happen in the chat: the server asks the
// client to open a page in the person's browser (URL-mode elicitation). The
// answer says only that they agreed to open it, never that they paid.
//
// The same sealed state as a form's, bound to the same company, user, tool and
// arguments. Not single-use: answering twice does nothing, because an answer
// changes nothing.
export interface LinkOpener {
  ask(ctx: Pick<ServerContext, "mcpReq">, what: { tool: string; args: Record<string, unknown>; url: string; message: string }): Promise<InputRequiredResult>;
  // "none": this call carries no answer, so it is a first call.
  answer(ctx: Pick<ServerContext, "mcpReq">, what: { tool: string; args: Record<string, unknown> }): Promise<"none" | "opened" | "declined" | "invalid">;
}

const LINK_KEY = "open_page";

export function linkOpener({ tenant, key }: { tenant: TenantContext; key: string }): LinkOpener {
  const codecFor = ({ tool, args }: { tool: string; args: Record<string, unknown> }) => {
    assertConfirmationKey(key);
    return createRequestStateCodec<{ via: "link" }>({ key, ttlSeconds: CONFIRMATION_TTL_SECONDS, bind: () => bindingOf(tenant, { tool, args, summary: "open a link", word: "" }) });
  };
  return {
    async ask(ctx, what) {
      return inputRequired({
        inputRequests: { [LINK_KEY]: inputRequired.elicitUrl({ url: what.url, message: what.message }) },
        requestState: await codecFor(what).mint({ via: "link" }, ctx as ServerContext),
      });
    },
    async answer(ctx, what) {
      const given = inputResponse(ctx.mcpReq.inputResponses, LINK_KEY);
      const state = ctx.mcpReq.requestState<unknown>();
      if (given.kind === "missing" && typeof state !== "string") return "none";
      if (given.kind !== "elicit" || typeof state !== "string") return "invalid";
      try {
        if ((await codecFor(what).verify(state, ctx as ServerContext)).via !== "link") return "invalid";
      } catch {
        return "invalid";
      }
      return given.action === "accept" ? "opened" : "declined";
    },
  };
}

const PROBLEMS: Record<string, string> = {
  changed: "This confirmation is not one this server gave out, or it was altered.",
  expired: `This confirmation has expired: each one lasts ${CONFIRMATION_TTL_SECONDS / 60} minutes.`,
  bind: "This confirmation was given for something else: another user or company, other arguments, or what would happen has changed since the question was asked.",
  used: "This confirmation has already been used, and each one works once.",
};

// For a tool that can only describe its effect by doing it, inside a
// transaction: throwing this rolls the transaction back, so what the person
// is shown is exactly what would be saved. The tool returns `answer`.
export class NotConfirmed extends Error {
  constructor(readonly answer: NonNullable<Awaited<ReturnType<Confirm>>>) {
    super("not confirmed");
  }
}

// For the tool descriptions.
export const CONFIRM_NOTE = "Before it changes anything, it shows the user exactly what will happen and asks them to confirm.";

// Whether a tool's answer is the question, for the audit log.
export function isQuestion(result: unknown): boolean {
  if (typeof result !== "object" || result === null) return false;
  const r = result as { resultType?: unknown; structuredContent?: { confirmation?: unknown } };
  return r.resultType === "input_required" || (typeof r.structuredContent === "object" && r.structuredContent?.confirmation !== undefined);
}

// Text from the database or the caller, for a summary: on one line and in
// quotes, so a name can't pass itself off as part of the question.
export function quoted(text: string): string {
  return `"${oneLine(text).replaceAll('"', "'")}"`;
}

// Control characters, line separators and the invisible characters that
// reorder or hide text, all replaced by a space.
export function oneLine(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ").trim();
}

// The same JSON for the same value, whatever order its keys arrived in.
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined);
    return `{${entries.sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
