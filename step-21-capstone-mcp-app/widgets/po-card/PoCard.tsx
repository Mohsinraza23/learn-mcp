import type { Draft, PoCardOutput, PurchaseOrder } from "../../src/inventory/results";
import { Panel } from "../library";

const STATUS_TEXT: Record<PurchaseOrder["status"], string> = {
  pending_approval: "Waiting for approval",
  approved: "Approved, being sent",
  rejected: "Rejected",
  sent: "Sent to supplier",
  received: "Received",
  cancelled: "Cancelled",
};

// The order's way from submitted to received. Each step says done or not in
// words (a ✓ and "done"), never by colour alone.
export function Timeline({ order }: { order: PurchaseOrder }) {
  const steps: { label: string; at: string | null }[] = [
    { label: "Submitted", at: order.submitted_at },
    { label: order.status === "rejected" ? "Rejected" : "Approved", at: order.decided_at },
    { label: "Sent", at: order.sent_at },
    { label: "Received", at: order.received_at },
  ];
  return (
    <ol className="stack" aria-label="Order progress">
      {steps.map((step) => (
        <li key={step.label}>
          {step.at ? "✓ " : "○ "}
          {step.label}
          {step.at ? ` (done ${step.at.slice(0, 10)})` : " (not yet)"}
        </li>
      ))}
      {order.status === "cancelled" && <li>✕ Cancelled {order.cancelled_at?.slice(0, 10)}{order.end_reason ? ` (${order.end_reason.replaceAll("_", " ")})` : ""}</li>}
    </ol>
  );
}

function Lines({ lines, currency, total }: { lines: { sku: string; name: string; quantity: number; unit_cost: string; line_total: string; available?: boolean }[]; currency: string; total: string }) {
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th scope="col">SKU</th>
            <th scope="col">Product</th>
            <th scope="col" className="num">Qty</th>
            <th scope="col" className="num">Unit ({currency})</th>
            <th scope="col" className="num">Line ({currency})</th>
          </tr>
        </thead>
        <tbody>
          {lines.map((line) => (
            <tr key={line.sku}>
              <td>{line.sku}</td>
              <td className="wrap">
                {line.name}
                {line.available === false ? " (no longer available)" : ""}
              </td>
              <td className="num">{line.quantity}</td>
              <td className="num">{line.unit_cost}</td>
              <td className="num">{line.line_total}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row" colSpan={4}>
              Total
            </th>
            <td className="num">{total}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}

export function OrderCard({ order }: { order: PurchaseOrder }) {
  const caption = [
    `${STATUS_TEXT[order.status]} · ${order.supplier} (lead time ${order.supplier_lead_time_days} days)`,
    order.expected_on && order.status === "sent" ? `Expected ${order.expected_on}${order.late ? ": LATE" : ""}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <Panel title={`Purchase order ${order.po_number}`} caption={caption}>
      <Timeline order={order} />
      <Lines lines={order.lines} currency={order.currency} total={order.total} />
      {order.note && <p className="muted">Note: {order.note}</p>}
      {order.reminders.length > 0 && (
        <p className="notice" role="status">
          Open reminders: {order.reminders.map((r) => `${r.kind.replaceAll("_", " ")} (×${r.times}, since ${r.since.slice(0, 10)})`).join("; ")}
        </p>
      )}
    </Panel>
  );
}

export interface DraftCardProps {
  draft: Draft;
  submitting?: boolean;
  error?: string | null;
  onSubmit?: () => void;
}

export function DraftCard({ draft, submitting = false, error = null, onSubmit }: DraftCardProps) {
  if (draft.empty) {
    return (
      <Panel title="Your purchase-order draft">
        <p className="notice">Your draft is empty. Ask to add items, or open the reorder form.</p>
      </Panel>
    );
  }
  const blocked = draft.lines.some((line) => !line.available);
  return (
    <Panel
      title="Your purchase-order draft"
      caption={`For ${draft.supplier ?? "no supplier"} · not submitted yet`}
      busy={submitting}
      error={error}
      action={onSubmit && !blocked ? { label: "Submit for approval", busyLabel: "Submitting…", onPress: onSubmit } : undefined}
    >
      <Lines lines={draft.lines} currency={draft.currency} total={draft.total} />
      {blocked && <p className="notice">Remove the lines marked "no longer available" before submitting.</p>}
    </Panel>
  );
}

export function PoCard({ data, ...draftProps }: { data: PoCardOutput } & Omit<DraftCardProps, "draft">) {
  if (data.order) return <OrderCard order={data.order} />;
  if (data.draft) return <DraftCard draft={data.draft} {...draftProps} />;
  return <p className="notice">Nothing to show.</p>;
}
