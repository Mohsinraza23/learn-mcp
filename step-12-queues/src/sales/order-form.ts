import type { ReadQuery } from "../db";
import { FORM_OPTION_LIMIT, todayUtc, type OpenOrderFormOutput } from "./schema";

// The choices the order form offers: the company's own customers and
// products. Fixed SQL, like every other query here: the company is $1, from
// the tenant context, and row-level security filters the same rows again.
// One row past the limit is read, to tell whether the list was cut short.
const CUSTOMERS_SQL = `
SELECT name, email
  FROM customers
 WHERE org_id = $1
 ORDER BY name, email
 LIMIT $2`;

const PRODUCTS_SQL = `
SELECT name, list_price::text AS list_price
  FROM products
 WHERE org_id = $1
 ORDER BY name
 LIMIT $2`;

export async function orderFormOptions(query: ReadQuery, orgId: string): Promise<OpenOrderFormOutput> {
  const customers = await query<{ name: string; email: string }>(CUSTOMERS_SQL, [orgId, FORM_OPTION_LIMIT + 1]);
  const products = await query<{ name: string; list_price: string }>(PRODUCTS_SQL, [orgId, FORM_OPTION_LIMIT + 1]);
  return {
    customers: customers.slice(0, FORM_OPTION_LIMIT),
    products: products.slice(0, FORM_OPTION_LIMIT),
    more_customers: customers.length > FORM_OPTION_LIMIT,
    more_products: products.length > FORM_OPTION_LIMIT,
    today: todayUtc(),
  };
}
