import { type FormEvent, useState } from "react";
import type { CreateOrderInput, CreateOrderOutput, OpenOrderFormOutput } from "../../src/sales/schema";
import type { ToolState } from "../shared/useWidget";

// "confirm": nothing is saved yet. The server says exactly what it would save,
// and wants the same order again with this token.
export type SubmitResult = ToolState<CreateOrderOutput> | { status: "confirm"; summary: string; token: string };

export interface OrderFormProps {
  options: OpenOrderFormOutput;
  // Records the order. Missing when there is no host to call through.
  onSubmit?: (order: CreateOrderInput) => Promise<SubmitResult>;
}

interface Line {
  key: number;
  product: string;
  quantity: string;
}

const MAX_LINES = 50;
const ORDER_REF = /^[A-Za-z0-9-]{1,40}$/;

// The server's question. The person's own press of Confirm is the yes. The
// text comes from the server and quotes names, so React shows it as text only.
export function OrderQuestion({ summary, busy, onConfirm, onBack }: { summary: string; busy: boolean; onConfirm: () => void; onBack: () => void }) {
  return (
    <section aria-labelledby="confirm-title">
      <h1 id="confirm-title">Check this order</h1>
      <p style={{ whiteSpace: "pre-line" }}>{summary}</p>
      <div className="toolbar">
        <button type="button" className="primary" disabled={busy} onClick={onConfirm}>
          {busy ? "Creating…" : "Confirm order"}
        </button>
        <button type="button" disabled={busy} onClick={onBack}>
          Go back
        </button>
      </div>
    </section>
  );
}

// An order-entry form. The customer and product lists come from
// open_order_form (the caller's own company only). Every name is shown as
// text: React escapes it, so a name that looks like HTML stays plain text.
//
// The form only collects the choice. The server checks everything again when
// create_order runs: that the customer and products belong to this company,
// the quantities, the date, and that the order number is new. It also sets
// each price from today's list price; the estimate here is only a guide.
export function OrderForm({ options, onSubmit }: OrderFormProps) {
  const { customers, products, today } = options;
  const [orderRef, setOrderRef] = useState("");
  const [saleDate, setSaleDate] = useState(today);
  const [customer, setCustomer] = useState("");
  const [lines, setLines] = useState<Line[]>([{ key: 0, product: "", quantity: "1" }]);
  const [nextKey, setNextKey] = useState(1);
  const [submitting, setSubmitting] = useState(false);
  const [outcome, setOutcome] = useState<SubmitResult | null>(null);
  // The order the question is about, sent again unchanged if the answer is yes.
  const [sent, setSent] = useState<CreateOrderInput | null>(null);

  async function send(order: CreateOrderInput) {
    if (!onSubmit || submitting) return;
    setSubmitting(true);
    try {
      setOutcome(await onSubmit(order));
    } finally {
      setSubmitting(false);
    }
  }

  if (customers.length === 0 || products.length === 0) {
    return <p className="notice">This company has no customers or no products yet, so there is nothing to put on an order.</p>;
  }

  if (outcome?.status === "ready") {
    const created = outcome.data;
    return (
      <section aria-labelledby="done-title">
        <h1 id="done-title">Order {created.order_ref} created</h1>
        <p className="notice success" role="status">
          {created.sale_date} for {created.customer}: {created.lines.length} line{created.lines.length === 1 ? "" : "s"}, total {created.total}.
        </p>
      </section>
    );
  }

  if (outcome?.status === "confirm" && sent) {
    const { summary, token } = outcome;
    return <OrderQuestion summary={summary} busy={submitting} onConfirm={() => void send({ ...sent, confirmation_token: token })} onBack={() => setOutcome(null)} />;
  }

  const price = (name: string) => products.find((p) => p.name === name)?.list_price;
  const estimate = lines.reduce((sum, line) => sum + Number(price(line.product) ?? 0) * (Number(line.quantity) || 0), 0);
  const chosen = new Set(lines.map((l) => l.product).filter(Boolean));
  const problem = !ORDER_REF.test(orderRef.trim())
    ? "Give the order a number: 1 to 40 letters, digits or hyphens, such as HS-2001."
    : !customer
      ? "Choose a customer."
      : lines.some((l) => !l.product)
        ? "Choose a product on every line."
        : chosen.size !== lines.length
          ? "Each product may appear on one line only."
          : lines.some((l) => !/^\d+$/.test(l.quantity) || Number(l.quantity) < 1 || Number(l.quantity) > 10_000)
            ? "Each quantity must be a whole number from 1 to 10000."
            : null;

  const update = (key: number, change: Partial<Line>) => setLines((all) => all.map((l) => (l.key === key ? { ...l, ...change } : l)));

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (problem) return;
    const order: CreateOrderInput = {
      order_ref: orderRef.trim(),
      ...(saleDate && saleDate !== today ? { sale_date: saleDate } : {}),
      customer_email: customer,
      lines: lines.map((l) => ({ product: l.product, quantity: Number(l.quantity) })),
    };
    setSent(order);
    await send(order);
  }

  return (
    <form onSubmit={(event) => void submit(event)} aria-labelledby="form-title" noValidate>
      <h1 id="form-title">New order</h1>
      {(options.more_customers || options.more_products) && (
        <p className="muted">Only the first customers and products by name are listed. For any others, give the order in the chat.</p>
      )}

      <div className="row">
        <label>
          Order number
          <input value={orderRef} onChange={(e) => setOrderRef(e.target.value)} placeholder="HS-2001" maxLength={40} required />
        </label>
        <label>
          Date
          <input type="date" value={saleDate} max={today} min="2000-01-01" onChange={(e) => setSaleDate(e.target.value)} />
        </label>
      </div>

      <label>
        Customer
        <select value={customer} onChange={(e) => setCustomer(e.target.value)} required>
          <option value="">Choose a customer…</option>
          {customers.map((c) => (
            <option key={c.email} value={c.email}>
              {c.name} ({c.email})
            </option>
          ))}
        </select>
      </label>

      <fieldset>
        <legend>Products</legend>
        {lines.map((line, index) => (
          <div className="line" key={line.key}>
            <label>
              <span className="visually-hidden">Product on line {index + 1}</span>
              <select value={line.product} onChange={(e) => update(line.key, { product: e.target.value })}>
                <option value="">Choose a product…</option>
                {products.map((p) => (
                  <option key={p.name} value={p.name}>
                    {p.name} ({p.list_price})
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span className="visually-hidden">Quantity on line {index + 1}</span>
              <input
                type="number"
                inputMode="numeric"
                min={1}
                max={10000}
                value={line.quantity}
                onChange={(e) => update(line.key, { quantity: e.target.value })}
              />
            </label>
            <button
              type="button"
              aria-label={`Remove line ${index + 1}`}
              disabled={lines.length === 1}
              onClick={() => setLines((all) => all.filter((l) => l.key !== line.key))}
            >
              Remove
            </button>
          </div>
        ))}
        <div className="toolbar">
          <button
            type="button"
            disabled={lines.length >= MAX_LINES}
            onClick={() => {
              setLines((all) => [...all, { key: nextKey, product: "", quantity: "1" }]);
              setNextKey((k) => k + 1);
            }}
          >
            Add a product
          </button>
          <span className="muted">About {estimate.toFixed(2)} at today's list prices.</span>
        </div>
      </fieldset>

      {outcome?.status === "error" && (
        <p className="notice error" role="alert">
          {outcome.message}
        </p>
      )}
      {problem && orderRef !== "" && <p className="muted">{problem}</p>}

      <div className="toolbar">
        <button type="submit" className="primary" disabled={!onSubmit || problem !== null || submitting}>
          {submitting ? "Creating…" : "Create order"}
        </button>
        {!onSubmit && <span className="muted">Connect to the chat to create the order.</span>}
      </div>
    </form>
  );
}
