import { z } from "zod";
import type { ReadQuery } from "../db";
import { answerQuestion, type Answer } from "./questions";
import type { ListOrdersOutput, OrderRow, SummaryGroup } from "./schema";

// The SQL behind list_orders and get_sales_summary. Like questions.ts, every
// query is fixed text written here: the model's input only ever arrives as
// $-parameters, the company ($1) comes from the verified token, and every
// table is filtered and joined on org_id.

// ---- list_orders --------------------------------------------------------------

export interface OrderFilters {
  from: string | null;
  to: string | null;
  customer: string | null;
  product: string | null;
}

// Where the next page starts: just after this order, in newest-first order,
// and whose list it is. The model sees it only as an opaque nextCursor string.
//   v   the cursor format's version, so an old cursor is refused cleanly
//   o   the company it was given to
//   u   the user it was given to
//   d   the date of the last order on the page
//   id  that order's sale_id
// A cursor marks a place in one person's list (book lesson 18.12, rule 4), so
// it is refused for any other company or user, even one in the same company.
// It isn't signed: forging one gains nothing, because the query still filters
// on the caller's own org_id, so a cursor can only ever point into the
// caller's own orders. The company and user check makes a mix-up fail loudly
// instead of quietly paging through the wrong position.
const CURSOR_VERSION = 2;
const cursorShape = z.strictObject({
  v: z.literal(CURSOR_VERSION),
  o: z.string().min(1).max(100),
  u: z.string().min(1).max(100),
  d: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  id: z.number().int().positive().max(2_147_483_647),
});
type Cursor = z.infer<typeof cursorShape>;

// Whose list a cursor belongs to: the caller's tenant context fits this.
export interface CursorOwner {
  orgId: string;
  userId: string;
}

export class BadCursorError extends Error {}

export function encodeCursor(owner: CursorOwner, position: { d: string; id: number }): string {
  const cursor: Cursor = { v: CURSOR_VERSION, o: owner.orgId, u: owner.userId, d: position.d, id: position.id };
  return btoa(JSON.stringify(cursor)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Turns a nextCursor back into a position, or throws BadCursorError if it was
// changed, truncated or made up, or was given to another company or user.
// The same error for every case, so a refusal says nothing about whose it was.
export function decodeCursor(text: string, owner: CursorOwner): { d: string; id: number } {
  let cursor: Cursor;
  try {
    const json = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
    cursor = cursorShape.parse(JSON.parse(json));
  } catch {
    throw new BadCursorError("That cursor is not one this server gave out.");
  }
  if (cursor.o !== owner.orgId || cursor.u !== owner.userId) {
    throw new BadCursorError("That cursor is not one this server gave out.");
  }
  return { d: cursor.d, id: cursor.id };
}

// The filter text is matched as plain text: \, % and _ would otherwise be
// pattern characters in ILIKE, so "50%" finds "50%", not everything.
function containsPattern(text: string | null): string | null {
  return text === null ? null : `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

// The orders the filters select: $1 company, $2 from, $3 to, $4 customer
// pattern, $5 product pattern. Shared by the page query and the totals query,
// so the two can never disagree about which orders match.
const MATCHING_ORDERS = `
  FROM sales AS s
  JOIN customers AS cu ON cu.org_id = s.org_id AND cu.customer_id = s.customer_id
  WHERE s.org_id = $1
    AND ($2::date IS NULL OR s.sale_date >= $2::date)
    AND ($3::date IS NULL OR s.sale_date <= $3::date)
    AND ($4::text IS NULL OR cu.name ILIKE $4 ESCAPE '\\' OR cu.email ILIKE $4 ESCAPE '\\')
    AND ($5::text IS NULL OR EXISTS (
      SELECT 1
      FROM sale_lines AS pl
      JOIN products AS p ON p.org_id = pl.org_id AND p.product_id = pl.product_id
      WHERE pl.org_id = s.org_id AND pl.sale_id = s.sale_id AND p.name ILIKE $5 ESCAPE '\\'
    ))`;

// One page, newest first. Keyset pagination: instead of OFFSET (which reads
// and throws away every earlier row, and skips or repeats rows when orders are
// added between pages), the page starts just after the last order of the
// previous page. sale_id breaks ties between orders on the same day, so the
// order is total and no order is ever shown twice or skipped.
// $6 and $7 are the cursor's date and ID (NULL for the first page); $8 is the
// page size plus one, to tell whether another page exists.
export const LIST_ORDERS_SQL = `
  SELECT s.sale_id                                  AS sale_id,
         s.order_ref,
         to_char(s.sale_date, 'YYYY-MM-DD')         AS sale_date,
         cu.name                                    AS customer,
         (SELECT count(*)::int FROM sale_lines AS l WHERE l.org_id = s.org_id AND l.sale_id = s.sale_id) AS lines,
         (SELECT coalesce(sum(l.quantity), 0)::int FROM sale_lines AS l WHERE l.org_id = s.org_id AND l.sale_id = s.sale_id) AS units,
         (SELECT coalesce(sum(l.quantity * l.unit_price), 0)::numeric(14,2)::text FROM sale_lines AS l WHERE l.org_id = s.org_id AND l.sale_id = s.sale_id) AS total
  ${MATCHING_ORDERS}
    AND ($6::date IS NULL OR (s.sale_date, s.sale_id) < ($6::date, $7::int))
  ORDER BY s.sale_date DESC, s.sale_id DESC
  LIMIT $8`;

// How many orders match in all, and their value: the same filters, no cursor.
export const MATCHING_TOTALS_SQL = `
  SELECT count(*)::int AS orders,
         coalesce(sum((SELECT sum(l.quantity * l.unit_price) FROM sale_lines AS l WHERE l.org_id = s.org_id AND l.sale_id = s.sale_id)), 0)::numeric(14,2)::text AS revenue
  ${MATCHING_ORDERS}`;

// The caller (company and user) comes from the tenant context: the company is
// $1 in every query, and both are checked against, and written into, the cursor.
export async function listOrders(
  query: ReadQuery,
  caller: CursorOwner,
  filters: OrderFilters,
  page: { limit: number; cursor: string | null },
): Promise<ListOrdersOutput> {
  const after = page.cursor === null ? null : decodeCursor(page.cursor, caller);
  const matching = [caller.orgId, filters.from, filters.to, containsPattern(filters.customer), containsPattern(filters.product)];

  const rows = await query<OrderRow & { sale_id: number }>(LIST_ORDERS_SQL, [
    ...matching,
    after?.d ?? null,
    after?.id ?? null,
    page.limit + 1,
  ]);
  const [totals] = await query<{ orders: number; revenue: string }>(MATCHING_TOTALS_SQL, matching);

  const pageRows = rows.slice(0, page.limit);
  const last = pageRows.at(-1);
  const nextCursor = rows.length > page.limit && last ? encodeCursor(caller, { d: last.sale_date, id: last.sale_id }) : null;

  // sale_id is the database's own number, only needed for the cursor. The
  // model works with order_ref, the number printed on the receipt.
  const orders = pageRows.map(({ sale_id: _id, ...order }) => order);
  return { orders, matching: totals ?? { orders: 0, revenue: "0.00" }, nextCursor };
}

// ---- get_sales_summary ----------------------------------------------------------

// Each grouping reuses one of answer_business_question's reviewed queries.
const SUMMARY_QUESTION = {
  month: "monthly_revenue",
  product: "top_products",
  customer: "best_customers",
} as const satisfies Record<SummaryGroup, string>;

export interface Summary {
  breakdown: Answer;
  totals: { orders: number; units: number; revenue: string };
}

export async function salesSummary(
  query: ReadQuery,
  orgId: string,
  groupBy: SummaryGroup,
  options: { from: string | null; to: string | null; limit: number },
): Promise<Summary> {
  const breakdown = await answerQuestion(query, orgId, SUMMARY_QUESTION[groupBy], options);
  // revenue_summary always returns exactly one row, zeros when there are no sales.
  const whole = await answerQuestion(query, orgId, "revenue_summary", { ...options, limit: 1 });
  const row = whole.rows[0] ?? {};
  return {
    breakdown,
    totals: { orders: Number(row.orders ?? 0), units: Number(row.units ?? 0), revenue: String(row.revenue ?? "0.00") },
  };
}
