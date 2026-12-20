import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Answer } from "../answer/Answer";
import { OrderForm, OrderQuestion } from "../order-form/OrderForm";
import { OrdersTable } from "../orders-table/OrdersTable";
import { SalesChart } from "../sales-chart/SalesChart";
import { TaskStatus } from "../task-status/TaskStatus";
import { builtReport } from "./report-status";

// Text the server didn't write (customer and product names, typed by anyone
// with access to the data) must reach the page as text, never as HTML (book
// lesson 20.7). Each widget is rendered with names that are page code, and
// the markup must hold them escaped, with no element or handler created.

const HOSTILE = [
  `<img src=x onerror=alert(1)>`,
  `<script>alert("x")</script>`,
  `"><svg onload=alert(1)>`,
  `javascript:alert(1)`,
];

// Escaped as React escapes text: the characters show, and no tag can open.
const escaped = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#x27;");

function expectInert(html: string): void {
  expect(html).not.toMatch(/<img\b/i);
  expect(html).not.toMatch(/<script\b/i);
  expect(html).not.toMatch(/<svg\b/i);
  // No event handler attribute on any element. Attribute values are blanked
  // first: an escaped name inside title="..." may spell "onload=" as text,
  // which is harmless. React escapes a value's own quotes as &quot;, so a
  // value can't close its quotes and start a real attribute.
  const tags = html.match(/<[a-z][^>]*>/gi) ?? [];
  for (const tag of tags) expect(tag.replace(/"[^"]*"/g, '""'), tag).not.toMatch(/\son[a-z]+\s*=/i);
  // No link that could run code.
  expect(html).not.toMatch(/href\s*=\s*["']?javascript:/i);
}

describe.each(HOSTILE)("a name of %s", (name) => {
  it("shows as text in the orders table", () => {
    const html = renderToStaticMarkup(
      <OrdersTable
        data={{
          orders: [{ order_ref: "HS-1", sale_date: "2026-03-01", customer: name, lines: 1, units: 2, total: "10.00" }],
          matching: { orders: 1, revenue: "10.00" },
          nextCursor: null,
        }}
        filters={{ customer: name }}
      />,
    );
    expectInert(html);
    expect(html).toContain(escaped(name));
  });

  it("shows as text in the order form's confirmation", () => {
    const summary = `Create order HS-1 for "${name}"`;
    const html = renderToStaticMarkup(<OrderQuestion summary={summary} busy={false} onConfirm={() => {}} onBack={() => {}} />);
    expectInert(html);
    expect(html).toContain(escaped(summary));
  });

  it("shows as text in the sales chart", () => {
    const html = renderToStaticMarkup(
      <SalesChart
        data={{
          group_by: "customer",
          title: "Customers by total spent",
          from: null,
          to: null,
          columns: [
            { name: "customer", kind: "text", description: "Customer" },
            { name: "total_spent", kind: "money", description: "Total spent" },
          ],
          rows: [{ customer: name, total_spent: "10.00" }],
          totals: { orders: 1, units: 2, revenue: "10.00" },
          truncated: false,
        }}
      />,
    );
    expectInert(html);
    expect(html).toContain(escaped(name));
  });

  it.each(["best_customers", "largest_orders"])("shows as text in the answer to %s", (question) => {
    const html = renderToStaticMarkup(
      <Answer
        data={{
          question,
          title: "An answer",
          from: null,
          to: null,
          columns: [
            { name: "customer", kind: "text", description: "Customer" },
            { name: "total", kind: "money", description: "Total" },
          ],
          rows: [{ customer: name, total: "10.00" }],
          truncated: false,
        }}
      />,
    );
    expectInert(html);
    expect(html).toContain(escaped(name));
  });

  it("shows as text in the finished report", () => {
    const html = renderToStaticMarkup(<TaskStatus data={builtReport(name)} />);
    expectInert(html);
    expect(html).toContain(escaped(name));
  });

  it("shows as text in the order form's customer and product lists", () => {
    const html = renderToStaticMarkup(
      <OrderForm
        options={{
          customers: [{ name, email: "x@example.test" }],
          products: [{ name, list_price: "1.00" }],
          more_customers: false,
          more_products: false,
          today: "2026-12-08",
        }}
      />,
    );
    expectInert(html);
    expect(html).toContain(escaped(name));
  });
});

it("an ordinary name still shows exactly", () => {
  const html = renderToStaticMarkup(
    <OrdersTable
      data={{
        orders: [{ order_ref: "HS-1", sale_date: "2026-03-01", customer: "Aisha Khan", lines: 1, units: 2, total: "10.00" }],
        matching: { orders: 1, revenue: "10.00" },
        nextCursor: null,
      }}
      filters={{}}
    />,
  );
  expect(html).toContain("<td class=\"wrap\">Aisha Khan</td>");
});
