import { type ReactNode, useId } from "react";

// The props every library component takes. A screen fills them from its tool's
// result, so all the screens say the same things in the same places.
export interface PanelProps {
  title: string;
  // One line under the title: the range, the totals, what was left out.
  caption?: string;
  // A call is on its way. The old data stays on show, and buttons wait.
  busy?: boolean;
  // What went wrong with the last call, in words. The old data stays on show.
  error?: string | null;
  // 1 for a screen's own title, 2 for a part inside another one.
  level?: 1 | 2;
}

export interface Action {
  label: string;
  // Shown while busy.
  busyLabel?: string;
  onPress: () => void;
}

// The frame around every component: title, caption, content, error, button.
// Each string is put on the page as {text}, which React escapes, so a name
// like "<img onerror=...>" shows up as those characters and nothing more.
export function Panel({ title, caption, busy = false, error = null, level = 1, action, children }: PanelProps & { action?: Action; children?: ReactNode }) {
  const id = useId();
  const Heading = level === 1 ? "h1" : "h2";
  return (
    <section aria-labelledby={id} aria-busy={busy}>
      <Heading id={id}>{title}</Heading>
      {caption && (
        <p className="muted" aria-live="polite">
          {caption}
        </p>
      )}
      {children}
      <ErrorNotice error={error} />
      {action && (
        <div className="toolbar">
          <button type="button" onClick={action.onPress} disabled={busy}>
            {busy ? (action.busyLabel ?? "Loading…") : action.label}
          </button>
        </div>
      )}
    </section>
  );
}

export function ErrorNotice({ error }: { error?: string | null }) {
  if (!error) return null;
  return (
    <p className="notice error" role="alert">
      {error}
    </p>
  );
}
