import { z } from "zod";
import { planSchema } from "../billing/plans";
import { EMAIL_SHAPE, isRealDate, ONE_LINE, todayUtc } from "../sales/schema";
import { tenantEnvelopeSchema } from "../tenant";
import { CSV_COLUMNS, IMPORT_LIMITS, type CsvRow } from "./csv";

// ---- The queue message -------------------------------------------------------

// One message is one batch of whole orders from one import. It carries the
// step 7 tenant envelope: the company and user come from the verified token of
// the call that started the import, never from the CSV. The consumer checks
// every message against this schema before reading anything in it.
export const importMessageSchema = z.strictObject({
  v: z.literal(1),
  envelope: tenantEnvelopeSchema,
  importId: z.uuid(),
  // The plan the import was started on (step 20). Left out: the free plan.
  plan: planSchema.optional(),
  batchNo: z.number().int().min(1).max(IMPORT_LIMITS.rows),
  rows: z
    .array(
      z.strictObject({
        rowNo: z.number().int().min(2).max(IMPORT_LIMITS.rows + 1),
        cells: z.array(z.string().max(IMPORT_LIMITS.cellChars + 1)).max(20),
      }),
    )
    .min(1)
    .max(IMPORT_LIMITS.batchRows),
});
export type ImportMessage = z.infer<typeof importMessageSchema>;

// The producer side, as the tool sees it: the IMPORT_QUEUE binding fits it,
// and tests can pass a stand-in.
export interface ImportQueue {
  sendBatch(messages: Iterable<MessageSendRequest<ImportMessage>>): Promise<unknown>;
}

// ---- One order, checked row by row -------------------------------------------

export interface ValidOrder {
  orderRef: string;
  saleDate: string;
  customerEmail: string;
  lines: { product: string; quantity: number }[];
  rowNos: number[];
}

export type RowFailure = { rowNo: number; reason: string };

// Checks the rows of ONE order (rows sharing an order_ref). Returns the order,
// or a reason for every row: if any row of an order is bad, the whole order is
// left out, so no order is ever saved with a line missing.
export function checkOrderRows(rows: CsvRow[], today: string = todayUtc()): { ok: true; order: ValidOrder } | { ok: false; failures: RowFailure[] } {
  const reasons = new Map<number, string>();
  for (const row of rows) {
    const reason = rowProblem(row, today);
    if (reason) reasons.set(row.rowNo, reason);
  }

  const first = rows[0];
  if (first && reasons.size === 0) {
    const [, saleDate, email] = first.cells;
    const products = new Set<string>();
    for (const row of rows) {
      const [, date, rowEmail, product] = row.cells;
      if (date !== saleDate) reasons.set(row.rowNo, `sale_date differs from row ${first.rowNo} of the same order (${shown(saleDate)}); every row of one order needs the same sale_date.`);
      else if (rowEmail?.toLowerCase() !== email?.toLowerCase()) reasons.set(row.rowNo, `customer_email differs from row ${first.rowNo} of the same order; every row of one order needs the same customer.`);
      else if (products.has(product ?? "")) reasons.set(row.rowNo, `${shown(product)} appears twice in this order; put the total quantity on one row.`);
      products.add(product ?? "");
    }
  }

  if (reasons.size > 0) {
    const bad = [...reasons.keys()].sort((a, b) => a - b).join(", ");
    return {
      ok: false,
      failures: rows.map((row) => ({
        rowNo: row.rowNo,
        reason: reasons.get(row.rowNo) ?? `Not imported because row(s) ${bad} of the same order failed; fix those and import this order again.`,
      })),
    };
  }

  const [orderRef = "", saleDate = "", customerEmail = ""] = first?.cells ?? [];
  return {
    ok: true,
    order: {
      orderRef,
      saleDate,
      customerEmail: customerEmail.toLowerCase(),
      lines: rows.map((row) => ({ product: row.cells[3] ?? "", quantity: Number(row.cells[4]) })),
      rowNos: rows.map((row) => row.rowNo),
    },
  };
}

// The first thing wrong with one row, or null. The rules match create_order's
// input schema, so an imported order is held to the same standard.
function rowProblem(row: CsvRow, today: string): string | null {
  if (row.cells.length !== CSV_COLUMNS.length) {
    return `has ${row.cells.length} cell(s); every row needs ${CSV_COLUMNS.length}: ${CSV_COLUMNS.join(", ")}.`;
  }
  const [orderRef = "", saleDate = "", email = "", product = "", quantity = ""] = row.cells;
  if (!/^[A-Za-z0-9-]{1,40}$/.test(orderRef)) return `order_ref ${shown(orderRef)} must be 1 to 40 letters, digits or hyphens, such as HS-2001.`;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(saleDate) || !isRealDate(saleDate)) return `sale_date ${shown(saleDate)} is not a real date written as YYYY-MM-DD.`;
  if (saleDate < "2000-01-01") return `sale_date ${shown(saleDate)} is before 2000-01-01.`;
  if (saleDate > today) return `sale_date ${shown(saleDate)} is in the future.`;
  if (email.length < 3 || email.length > 254 || !EMAIL_SHAPE.test(email)) return `customer_email ${shown(email)} is not an email address.`;
  if (product.length < 1 || product.length > 100) return "product must be 1 to 100 characters: the product's exact catalog name.";
  if (!ONE_LINE.test(product)) return `product ${shown(product)} must be one line of text.`;
  if (!/^\d{1,5}$/.test(quantity) || Number(quantity) < 1 || Number(quantity) > 10_000) return `quantity ${shown(quantity)} must be a whole number from 1 to 10000.`;
  return null;
}

// A CSV value quoted in a reason, cut short. Reasons are shown to the model as
// data, inside quotes, so a long cell can't fill its context.
export function shown(value: string | undefined): string {
  const text = (value ?? "").replace(/\p{Cc}/gu, " ");
  return `"${text.length > 40 ? `${text.slice(0, 40)}…` : text}"`;
}

// Groups a batch's rows back into orders, in the order they came.
export function ordersIn(rows: CsvRow[]): CsvRow[][] {
  const groups = new Map<string, CsvRow[]>();
  for (const row of rows) {
    const key = row.cells[0] ? `ref:${row.cells[0]}` : `row:${row.rowNo}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return [...groups.values()];
}
