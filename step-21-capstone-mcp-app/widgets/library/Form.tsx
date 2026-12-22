import type { ReactNode } from "react";
import { ErrorNotice, Panel, type PanelProps } from "./Panel";

export interface FormProps extends PanelProps {
  data: {
    submitLabel: string;
    busyLabel: string;
    // Why it can't be sent yet, in words, or null when it can. It is a help
    // for the person, not a check: the server checks everything again.
    problem: string | null;
    // Whether to show the problem yet. Not on an untouched form.
    showProblem?: boolean;
  };
  // Missing when there is no host to send it through.
  onSubmit?: () => void;
  // The fields.
  children: ReactNode;
}

// Fields, what is wrong with them, and one button that sends them.
export function Form({ data, onSubmit, children, error, ...panel }: FormProps) {
  const blocked = !onSubmit || data.problem !== null || panel.busy === true;
  return (
    <Panel {...panel}>
      <form
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          if (!blocked) onSubmit();
        }}
      >
        {children}
        {/* Beside the button that was pressed, so it is seen. */}
        <ErrorNotice error={error} />
        {data.problem && data.showProblem && <p className="muted">{data.problem}</p>}
        <div className="toolbar">
          <button type="submit" className="primary" disabled={blocked}>
            {panel.busy ? data.busyLabel : data.submitLabel}
          </button>
          {!onSubmit && <span className="muted">Connect to the chat to send this form.</span>}
        </div>
      </form>
    </Panel>
  );
}
