import { type App, useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { useEffect, useState } from "react";
import type { z } from "zod";

// What a widget knows about its tool's result. "waiting" until the host sends
// it, then data that passed the tool's own output schema, or a message.
export type ToolState<T> =
  | { status: "waiting" }
  | { status: "ready"; data: T }
  | { status: "error"; message: string }
  | { status: "cancelled" };

export type CallResult = Awaited<ReturnType<App["callServerTool"]>>;
type TextBlock = Extract<CallResult["content"][number], { type: "text" }>;

// The text half of a tool result: what the model and a client without
// widgets see. For an error it is the server's recoverable message.
export function textOf(result: CallResult): string | undefined {
  return result.content?.find((block): block is TextBlock => block.type === "text")?.text;
}

// Turns a tool result (the first one from the host, or one from
// callServerTool) into a state. The structured half is checked against the
// same Zod schema the server's outputSchema uses (src/widgets/table.ts and each tool's result schema), so the
// widget never renders data of a shape it doesn't expect.
export function readResult<T>(result: CallResult, schema: z.ZodType<T>): ToolState<T> {
  if (result.isError) return { status: "error", message: textOf(result) ?? "The server reported an error." };
  const parsed = schema.safeParse(result.structuredContent);
  if (!parsed.success) {
    return { status: "error", message: "The server sent data this screen doesn't recognise. The text answer in the chat still has it." };
  }
  return { status: "ready", data: parsed.data };
}

// Connects a widget to its host with the standard MCP Apps API, and nothing
// client-specific, so the same widget works in Claude and ChatGPT.
//
// - The handlers are set in onAppCreated, before connect(): the host may send
//   the tool's input and result as soon as the widget says it is ready.
// - The widget holds no company or user ID, and never sends one. Any tool it
//   calls back goes through the host on the user's own connection, so the
//   server resolves the company again from the token, as for any call.
// - useHostStyles applies the host's theme (light or dark) and its CSS
//   variables, so the widget looks like part of the chat.
export function useWidget<T>(name: string, schema: z.ZodType<T>) {
  const [state, setState] = useState<ToolState<T>>({ status: "waiting" });
  const [args, setArgs] = useState<Record<string, unknown>>({});

  const { app, error } = useApp({
    appInfo: { name, version: "1.0.0" },
    capabilities: {},
    onAppCreated: (created) => {
      created.ontoolinput = (params) => setArgs(params.arguments ?? {});
      created.ontoolresult = (result) => setState(readResult(result, schema));
      created.ontoolcancelled = () => setState({ status: "cancelled" });
    },
  });

  useHostStyles(app, app?.getHostContext());
  useSafeArea(app);

  return { app, connectError: error, state, setState, args };
}

// Keeps content out from under a phone's notch or the host's message box, by
// padding the page with the insets the host reports.
function useSafeArea(app: App | null): void {
  useEffect(() => {
    if (!app) return;
    const apply = (insets?: { top: number; right: number; bottom: number; left: number }) => {
      if (!insets) return;
      const style = document.documentElement.style;
      for (const side of ["top", "right", "bottom", "left"] as const) style.setProperty(`--safe-${side}`, `${insets[side]}px`);
    };
    apply(app.getHostContext()?.safeAreaInsets);
    const onChange = (context: { safeAreaInsets?: { top: number; right: number; bottom: number; left: number } }) => apply(context.safeAreaInsets);
    app.addEventListener("hostcontextchanged", onChange);
    return () => app.removeEventListener("hostcontextchanged", onChange);
  }, [app]);
}

// Only the arguments a callback may repeat, copied from what the model sent.
// Anything else in the tool input is dropped, so a widget can't pass along an
// argument it doesn't know (the server would refuse it anyway).
export function pick(args: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(keys.filter((key) => args[key] !== undefined).map((key) => [key, args[key]]));
}
