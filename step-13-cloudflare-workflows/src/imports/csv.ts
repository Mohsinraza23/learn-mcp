// Reading an order CSV and cutting it into queue messages (step 12).
//
// bulk_import_orders only checks the file's SHAPE here: size, header, row
// count, which rows belong to which order. Whether each row's VALUES are right
// (a real date, a known customer, a product in the catalog) is checked later,
// row by row, by the queue consumer, which records a reason for every bad row
// instead of refusing the whole file.

// The header, exactly. One CSV row is one order line; rows with the same
// order_ref are one order (so an order with three products is three rows).
export const CSV_COLUMNS = ["order_ref", "sale_date", "customer_email", "product", "quantity"] as const;
export const CSV_HEADER = CSV_COLUMNS.join(",");

export const IMPORT_LIMITS = {
  // The CSV travels as text inside the tool call, so through the model's
  // context: keep it small (see NOTES.md, "Looking ahead: file uploads").
  chars: 200_000,
  rows: 2_000,
  // Rows per queue message. A message stays far below the 128 KB limit.
  batchRows: 50,
  // One order is one createOrder call, which takes at most 50 lines.
  orderLines: 50,
  // Longer cells are cut here and refused by the consumer, so one huge cell
  // can't make a message too big.
  cellChars: 300,
} as const;

// A CSV row as the consumer gets it: its row number in the file (the header is
// row 1, as a spreadsheet numbers it) and its cells, trimmed.
export interface CsvRow {
  rowNo: number;
  cells: string[];
}

export class CsvShapeError extends Error {}

// RFC 4180 CSV: commas between cells, double quotes around a cell that holds a
// comma, quote or line break, and "" for a quote inside one. CRLF or LF.
export function parseCsv(text: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let cell = "";
  let quoted = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 2;
          continue;
        }
        quoted = false;
      } else {
        cell += ch;
      }
      i += 1;
      continue;
    }
    if (ch === '"' && cell.trim() === "") {
      cell = "";
      quoted = true;
    } else if (ch === ",") {
      record.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      record.push(cell);
      records.push(record);
      record = [];
      cell = "";
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
    } else {
      cell += ch;
    }
    i += 1;
  }
  if (quoted) throw new CsvShapeError("The CSV has a quoted cell that is never closed (an odd number of double quotes). Check the file and send it again.");
  if (cell !== "" || record.length > 0) {
    record.push(cell);
    records.push(record);
  }
  // Blank lines (often one at the end of a file) are not rows.
  return records.filter((r) => !(r.length === 1 && r[0]?.trim() === ""));
}

// Checks the shape and returns the data rows with their row numbers.
export function readOrderCsv(text: string): CsvRow[] {
  if (text.length > IMPORT_LIMITS.chars) {
    throw new CsvShapeError(
      `The CSV is ${text.length.toLocaleString("en")} characters; the limit is ${IMPORT_LIMITS.chars.toLocaleString("en")}. Split it into smaller files and import each one.`,
    );
  }
  // A byte order mark from a spreadsheet export is not part of the header.
  const records = parseCsv(text.replace(/^﻿/, ""));
  const [header, ...data] = records;
  const seen = (header ?? []).map((c) => c.trim().toLowerCase()).join(",");
  if (seen !== CSV_HEADER) {
    throw new CsvShapeError(
      `The first line must be exactly the header ${CSV_HEADER} (one row per order line; rows with the same order_ref make one order). It was: ${seen.slice(0, 120) || "(empty)"}. Nothing was imported.`,
    );
  }
  if (data.length === 0) throw new CsvShapeError("The CSV has a header but no rows. Nothing was imported.");
  if (data.length > IMPORT_LIMITS.rows) {
    throw new CsvShapeError(`The CSV has ${data.length} rows; the limit is ${IMPORT_LIMITS.rows}. Split it into smaller files. Nothing was imported.`);
  }
  return data.map((cells, index) => ({
    rowNo: index + 2,
    cells: cells.map((c) => c.trim().slice(0, IMPORT_LIMITS.cellChars + 1)),
  }));
}

// Groups the rows into orders (by order_ref, in first-seen order) and packs
// whole orders into batches of at most 50 rows, so no order is ever split
// across two messages: each order is written in one transaction.
export function batchOrders(rows: CsvRow[]): CsvRow[][] {
  const orders = new Map<string, CsvRow[]>();
  for (const row of rows) {
    // A row with no order_ref is its own group; the consumer will refuse it.
    const key = row.cells[0] ? `ref:${row.cells[0]}` : `row:${row.rowNo}`;
    const group = orders.get(key) ?? [];
    group.push(row);
    orders.set(key, group);
  }
  for (const group of orders.values()) {
    if (group.length > IMPORT_LIMITS.orderLines) {
      throw new CsvShapeError(
        `Order ${group[0]?.cells[0]} has ${group.length} rows; one order may have at most ${IMPORT_LIMITS.orderLines} lines. Split it into two orders with different order_refs. Nothing was imported.`,
      );
    }
  }
  const batches: CsvRow[][] = [];
  let current: CsvRow[] = [];
  for (const group of orders.values()) {
    if (current.length + group.length > IMPORT_LIMITS.batchRows) {
      batches.push(current);
      current = [];
    }
    current.push(...group);
  }
  if (current.length > 0) batches.push(current);
  return batches;
}
