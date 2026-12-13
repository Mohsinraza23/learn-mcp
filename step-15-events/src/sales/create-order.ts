import type { Query } from "../db";
import type { CreateOrderOutput } from "./schema";

// The SQL behind create_order. The "order" is a row in sales and its "order
// items" are rows in sale_lines (step 5's names). Everything here runs inside
// one read-write transaction (database.readWrite), so either the order and all
// its lines are saved, or nothing is.
//
// As everywhere: the company ($1) comes from the verified token, the model's
// input only arrives as $-parameters, and every lookup filters on org_id.

// A problem with the input that the model can fix, such as an unknown customer
// or a duplicate order number. Throwing it rolls the transaction back; the
// tool turns its message into a tool error.
export class OrderInputError extends Error {}

// The order number is already used in this company (Postgres 23505 on
// (org_id, order_ref)). Still an OrderInputError, so create_order reports it
// as before; submit_draft tells it apart, to recognise its own earlier save.
export class DuplicateOrderRefError extends OrderInputError {}

export interface NewOrder {
  orderRef: string;
  saleDate: string;
  customerEmail: string;
  lines: { product: string; quantity: number }[];
}

// How many catalog names to suggest when a product isn't found.
const SUGGESTIONS = 20;

export async function createOrder(query: Query, orgId: string, order: NewOrder): Promise<CreateOrderOutput> {
  // 1. The customer, by email within this company. "Not found" reads the same
  //    whether no customer has that email or another company's customer does.
  const [customer] = await query<{ customer_id: number; name: string }>(
    "SELECT customer_id, name FROM customers WHERE org_id = $1 AND email = $2",
    [orgId, order.customerEmail],
  );
  if (!customer) {
    throw new OrderInputError(
      `No customer with the email ${order.customerEmail} was found in this company. create_order only adds orders for existing customers: check the email with the user (list_orders can show recent customers).`,
    );
  }

  // 2. Every product, by exact name within this company.
  const names = order.lines.map((line) => line.product);
  const products = await query<{ product_id: number; name: string }>(
    "SELECT product_id, name FROM products WHERE org_id = $1 AND name = ANY($2::text[])",
    [orgId, names],
  );
  const idByName = new Map(products.map((p) => [p.name, p.product_id]));
  const missing = names.filter((name) => !idByName.has(name));
  if (missing.length > 0) {
    const catalog = await query<{ name: string }>("SELECT name FROM products WHERE org_id = $1 ORDER BY name LIMIT $2", [orgId, SUGGESTIONS + 1]);
    const known = catalog.slice(0, SUGGESTIONS).map((p) => p.name);
    const more = catalog.length > SUGGESTIONS ? ", …" : "";
    throw new OrderInputError(
      `No product named ${missing.map((n) => `"${n}"`).join(", ")} was found in this company's catalog. Product names must match exactly. ${
        known.length > 0 ? `Products in the catalog: ${known.join(", ")}${more}.` : "The catalog has no products yet."
      } Nothing was saved.`,
    );
  }

  // 3. The order header. The (org_id, order_ref) UNIQUE constraint refuses a
  //    second order with the same number, even if two calls race each other,
  //    which is what makes a repeated call safe.
  let saleId: number;
  try {
    const [header] = await query<{ sale_id: number }>(
      "INSERT INTO sales (org_id, order_ref, sale_date, customer_id) VALUES ($1, $2, $3::date, $4) RETURNING sale_id",
      [orgId, order.orderRef, order.saleDate, customer.customer_id],
    );
    if (!header) throw new Error("INSERT … RETURNING gave no row.");
    saleId = header.sale_id;
  } catch (error) {
    // 23505 is unique_violation. Only the order number can collide here.
    if ((error as { code?: string }).code === "23505") {
      throw new DuplicateOrderRefError(
        `An order numbered ${order.orderRef} already exists in this company, so nothing new was saved. If this call is a retry, the order was already created: show it with list_orders. Otherwise, choose a different order_ref.`,
      );
    }
    throw error;
  }

  // 4. The lines, numbered from 1 in the order given. unit_price is copied
  //    from products.list_price by Postgres itself, inside this transaction:
  //    the price this customer pays is the list price right now, and it stays
  //    on the line when the catalog price changes later (step 5's design).
  const saved = await query<{ line_no: number; product_id: number; quantity: number; unit_price: string; line_total: string }>(
    `INSERT INTO sale_lines (org_id, sale_id, line_no, product_id, quantity, unit_price)
     SELECT $1, $2, l.line_no, p.product_id, l.quantity, p.list_price
     FROM unnest($3::int[], $4::int[], $5::int[]) AS l(line_no, product_id, quantity)
     JOIN products AS p ON p.org_id = $1 AND p.product_id = l.product_id
     RETURNING line_no, product_id, quantity,
               unit_price::numeric(14,2)::text AS unit_price,
               (quantity * unit_price)::numeric(14,2)::text AS line_total`,
    [
      orgId,
      saleId,
      order.lines.map((_, index) => index + 1),
      order.lines.map((line) => idByName.get(line.product)),
      order.lines.map((line) => line.quantity),
    ],
  );
  // A product removed between step 2 and here would make the join drop its
  // line. Throwing rolls back the header too, so no order is saved short.
  if (saved.length !== order.lines.length) {
    throw new Error(`Expected ${order.lines.length} order line(s) to be saved, but ${saved.length} were.`);
  }
  const nameById = new Map(products.map((p) => [p.product_id, p.name]));
  const lines = saved
    .sort((a, b) => a.line_no - b.line_no)
    .map(({ product_id, ...line }) => ({ ...line, product: nameById.get(product_id) ?? "" }))
    .map(({ line_no, product, quantity, unit_price, line_total }) => ({ line_no, product, quantity, unit_price, line_total }));

  const [sum] = await query<{ total: string }>(
    "SELECT coalesce(sum(quantity * unit_price), 0)::numeric(14,2)::text AS total FROM sale_lines WHERE org_id = $1 AND sale_id = $2",
    [orgId, saleId],
  );
  return {
    order_ref: order.orderRef,
    sale_date: order.saleDate,
    customer: customer.name,
    lines,
    total: sum?.total ?? "0.00",
  };
}

// An existing order by its number, in the same shape createOrder returns, plus
// the customer's email. Null if this company has no order with that number.
// submit_draft uses it after a retry, to show the order its earlier call saved.
export async function readOrder(
  query: Query,
  orgId: string,
  orderRef: string,
): Promise<{ order: CreateOrderOutput; customerEmail: string } | null> {
  const [header] = await query<{ sale_id: number; sale_date: string; customer: string; email: string }>(
    `SELECT s.sale_id, s.sale_date::text AS sale_date, c.name AS customer, c.email
     FROM sales AS s
     JOIN customers AS c ON c.org_id = s.org_id AND c.customer_id = s.customer_id
     WHERE s.org_id = $1 AND s.order_ref = $2`,
    [orgId, orderRef],
  );
  if (!header) return null;
  const lines = await query<{ line_no: number; product: string; quantity: number; unit_price: string; line_total: string }>(
    `SELECT l.line_no, p.name AS product, l.quantity,
            l.unit_price::numeric(14,2)::text AS unit_price,
            (l.quantity * l.unit_price)::numeric(14,2)::text AS line_total
     FROM sale_lines AS l
     JOIN products AS p ON p.org_id = l.org_id AND p.product_id = l.product_id
     WHERE l.org_id = $1 AND l.sale_id = $2
     ORDER BY l.line_no`,
    [orgId, header.sale_id],
  );
  const total = lines.reduce((cents, line) => cents + Math.round(Number(line.line_total) * 100), 0);
  return {
    customerEmail: header.email,
    order: {
      order_ref: orderRef,
      sale_date: header.sale_date,
      customer: header.customer,
      lines,
      total: (total / 100).toFixed(2),
    },
  };
}
