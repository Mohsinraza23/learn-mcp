import type { ToolState } from "./useWidget";

// The states every widget shares, apart from "ready". Each says what is going
// on in plain words, and an error repeats the server's own recoverable message.
export function Status({ state, connectError, what }: { state: ToolState<unknown>; connectError: Error | null; what: string }) {
  if (connectError) {
    return (
      <p className="notice" role="alert">
        This screen couldn't connect to the chat. The text answer in the chat has the same {what}.
      </p>
    );
  }
  switch (state.status) {
    case "waiting":
      return (
        <p className="notice" aria-live="polite">
          Loading {what}…
        </p>
      );
    case "cancelled":
      return <p className="notice">The request was cancelled.</p>;
    case "error":
      return (
        <p className="notice error" role="alert">
          {state.message}
        </p>
      );
    default:
      return null;
  }
}
