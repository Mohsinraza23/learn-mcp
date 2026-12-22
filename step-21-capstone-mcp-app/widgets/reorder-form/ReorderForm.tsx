import { useState } from "react";
import type { Draft, PurchaseOrder, ReorderFormOutput } from "../../src/inventory/results";
import { Form, Panel } from "../library";
import { DraftCard } from "../po-card/PoCard";

// What the form's two buttons can come back with.
export type Outcome<T> = { ok: true; value: T } | { ok: false; message: string };

export interface ReorderFormProps {
  data: ReorderFormOutput;
  // Missing when there is no host to call through.
  onAdd?: (change: { supplier: string; lines: { sku: string; quantity: number }[] }) => Promise<Outcome<Draft>>;
  onSubmit?: () => Promise<Outcome<PurchaseOrder>>;
}

const NO_SUPPLIER = "";

// Low items with editable quantities, for ONE supplier at a time (an order
// goes to one supplier), beside the user's draft. The form is a help: the
// server checks everything again, and the draft lives in the user's own
// Durable Object, so it is the same draft the chat sees.
export function ReorderForm({ data, onAdd, onSubmit }: ReorderFormProps) {
  const suppliers = data.suppliers.map((s) => s.name);
  const firstSupplier = data.draft.supplier ?? data.items.find((i) => i.supplier)?.supplier ?? suppliers[0] ?? NO_SUPPLIER;
  const [supplier, setSupplier] = useState(firstSupplier);
  const [quantities, setQuantities] = useState<Record<string, string>>(() => Object.fromEntries(data.items.map((i) => [i.sku, String(i.suggested_qty)])));
  const [draft, setDraft] = useState<Draft>(data.draft);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState<PurchaseOrder | null>(null);

  if (submitted) {
    return (
      <Panel title={`Submitted ${submitted.po_number}`}>
        <p className="notice success" role="status">
          {submitted.lines.length} line{submitted.lines.length === 1 ? "" : "s"} for {submitted.supplier}, total {submitted.currency} {submitted.total}. It is waiting for a manager's approval.
        </p>
      </Panel>
    );
  }

  // Items for the chosen supplier, and items with no preferred supplier.
  const shown = data.items.filter((i) => i.supplier === null || i.supplier.toLowerCase() === supplier.toLowerCase());
  const chosen = shown.filter((i) => (quantities[i.sku] ?? "") !== "" && quantities[i.sku] !== "0");
  const badQuantity = chosen.some((i) => !/^\d{1,6}$/.test(quantities[i.sku] ?? "") || Number(quantities[i.sku]) > 100000);
  const problem =
    supplier === NO_SUPPLIER ? "Choose a supplier."
    : chosen.length === 0 ? "Give a quantity for at least one item."
    : chosen.length > 20 ? "At most 20 items at a time."
    : badQuantity ? "Each quantity must be a whole number from 0 to 100000."
    : null;

  async function run<T>(action: () => Promise<Outcome<T>>, done: (value: T) => void) {
    setBusy(true);
    setError(null);
    try {
      const outcome = await action();
      if (outcome.ok) done(outcome.value);
      else setError(outcome.message);
    } finally {
      setBusy(false);
    }
  }

  if (data.items.length === 0 && draft.empty) {
    return (
      <Panel title="Reorder">
        <p className="notice">Nothing is low right now, and your draft is empty.</p>
      </Panel>
    );
  }

  return (
    <>
      <Form
        title="Reorder low stock"
        caption={`Quantities start at each item's suggested reorder quantity. Prices are in ${data.currency}.`}
        busy={busy}
        error={error}
        data={{ submitLabel: "Add to draft", busyLabel: "Saving…", problem, showProblem: true }}
        onSubmit={onAdd && (() => void run(() => onAdd({ supplier, lines: chosen.map((i) => ({ sku: i.sku, quantity: Number(quantities[i.sku]) })) }), setDraft))}
      >
        <label>
          Supplier
          <select value={supplier} onChange={(e) => setSupplier(e.target.value)} disabled={!draft.empty}>
            {supplier === NO_SUPPLIER && <option value={NO_SUPPLIER}>Choose…</option>}
            {suppliers.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
        {!draft.empty && <p className="muted">Your draft is for {draft.supplier}; submit or clear it to order from another supplier.</p>}
        {shown.length === 0 ? (
          <p className="notice">No low items for this supplier.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">SKU</th>
                  <th scope="col">Product</th>
                  <th scope="col" className="num">On hand</th>
                  <th scope="col" className="num">Reorder at</th>
                  <th scope="col" className="num">Order qty</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((item) => (
                  <tr key={item.sku}>
                    <td>{item.sku}</td>
                    <td className="wrap">{item.name}</td>
                    <td className="num">{item.on_hand}</td>
                    <td className="num">{item.reorder_point}</td>
                    <td className="num">
                      <input
                        aria-label={`Quantity of ${item.sku} to order`}
                        inputMode="numeric"
                        size={6}
                        value={quantities[item.sku] ?? ""}
                        onChange={(e) => setQuantities((all) => ({ ...all, [item.sku]: e.target.value.trim() }))}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Form>
      <DraftCard draft={draft} submitting={busy} onSubmit={onSubmit && (() => void run(onSubmit, setSubmitted))} />
    </>
  );
}
