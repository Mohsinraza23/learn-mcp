import { describe, expect, it } from "vitest";
import { batchOrders, CsvShapeError, IMPORT_LIMITS, parseCsv, readOrderCsv } from "../src/imports/csv";
import { checkOrderRows, importMessageSchema } from "../src/imports/messages";

// The CSV shape checks bulk_import_orders makes, and the row checks the
// consumer makes. No database: these are plain functions.

const HEADER = "order_ref,sale_date,customer_email,product,quantity";

describe("parseCsv", () => {
  it("reads quoted cells with commas, quotes and line breaks, and CRLF line ends", () => {
    expect(parseCsv('a,"b, c","say ""hi"""\r\n1,"two\nlines",3\n')).toEqual([
      ["a", "b, c", 'say "hi"'],
      ["1", "two\nlines", "3"],
    ]);
  });

  it("skips blank lines and refuses a quote that is never closed", () => {
    expect(parseCsv("a,b\n\n1,2\n\n")).toEqual([
      ["a", "b"],
      ["1", "2"],
    ]);
    expect(() => parseCsv('a,"b\n1,2')).toThrow(CsvShapeError);
  });
});

describe("readOrderCsv", () => {
  it("numbers rows as a spreadsheet does (the header is row 1) and trims cells", () => {
    expect(readOrderCsv(`${HEADER}\n HS-1 , 2026-01-02 ,a@example.com,Stapler,2`)).toEqual([
      { rowNo: 2, cells: ["HS-1", "2026-01-02", "a@example.com", "Stapler", "2"] },
    ]);
  });

  it("accepts the header in any case, and a byte order mark before it", () => {
    expect(readOrderCsv(`﻿${HEADER.toUpperCase()}\nX-1,2026-01-02,a@example.com,Stapler,1`)).toHaveLength(1);
  });

  it("refuses a wrong header, an empty file and files over the limits, saying what to do", () => {
    expect(() => readOrderCsv("ref,date,email,product,qty\nX,2026-01-01,a@b.c,P,1")).toThrow(/first line must be exactly the header/);
    expect(() => readOrderCsv(`${HEADER}\n`)).toThrow(/no rows/);
    expect(() => readOrderCsv(`${HEADER}\n${"X-1,2026-01-01,a@b.c,P,1\n".repeat(IMPORT_LIMITS.rows + 1)}`)).toThrow(/limit is 2000/);
    expect(() => readOrderCsv("x".repeat(IMPORT_LIMITS.chars + 1))).toThrow(/Split it into smaller files/);
  });

  it("cuts an over-long cell so the consumer refuses it, and the message stays small", () => {
    const [row] = readOrderCsv(`${HEADER}\nX-1,2026-01-01,a@b.c,${"p".repeat(5000)},1`);
    expect(row?.cells[3]).toHaveLength(IMPORT_LIMITS.cellChars + 1);
  });
});

describe("batchOrders", () => {
  const rows = (refs: string[]) => readOrderCsv(`${HEADER}\n${refs.map((r, i) => `${r},2026-01-01,a@b.c,P${i},1`).join("\n")}`);

  it("cuts 120 one-line orders into batches of 50, 50 and 20", () => {
    const batches = batchOrders(rows(Array.from({ length: 120 }, (_, i) => `O-${i}`)));
    expect(batches.map((b) => b.length)).toEqual([50, 50, 20]);
  });

  it("never splits an order across two batches, even when its rows are far apart in the file", () => {
    const refs = [...Array.from({ length: 48 }, (_, i) => `O-${i}`), "BIG", "BIG", "BIG", "LATE", "BIG"];
    const batches = batchOrders(rows(refs));
    const holding = batches.filter((b) => b.some((r) => r.cells[0] === "BIG"));
    expect(holding).toHaveLength(1);
    expect(holding[0]?.filter((r) => r.cells[0] === "BIG")).toHaveLength(4);
    for (const batch of batches) expect(batch.length).toBeLessThanOrEqual(IMPORT_LIMITS.batchRows);
  });

  it("refuses an order with more than 50 lines", () => {
    expect(() => batchOrders(rows(Array.from({ length: 51 }, () => "HUGE")))).toThrow(/at most 50 lines/);
  });
});

describe("checkOrderRows", () => {
  const row = (rowNo: number, cells: string[]) => ({ rowNo, cells });
  const TODAY = "2026-12-11";

  it("turns good rows into one order with every line", () => {
    const result = checkOrderRows(
      [row(2, ["HS-9", "2026-03-01", "Aisha.Khan@Example.com", "Stapler", "2"]), row(3, ["HS-9", "2026-03-01", "aisha.khan@example.com", "Copy paper A4 (box)", "1"])],
      TODAY,
    );
    expect(result).toEqual({
      ok: true,
      order: {
        orderRef: "HS-9",
        saleDate: "2026-03-01",
        customerEmail: "aisha.khan@example.com",
        lines: [
          { product: "Stapler", quantity: 2 },
          { product: "Copy paper A4 (box)", quantity: 1 },
        ],
        rowNos: [2, 3],
      },
    });
  });

  it.each([
    [["HS 9", "2026-03-01", "a@b.c", "P", "1"], /order_ref/],
    [["HS-9", "2026-02-30", "a@b.c", "P", "1"], /not a real date/],
    [["HS-9", "2027-01-01", "a@b.c", "P", "1"], /in the future/],
    [["HS-9", "2026-03-01", "not-an-email", "P", "1"], /not an email/],
    [["HS-9", "2026-03-01", "a@b.c", "", "1"], /product must be/],
    [["HS-9", "2026-03-01", "a@b.c", "P", "0"], /quantity/],
    [["HS-9", "2026-03-01", "a@b.c", "P", "2.5"], /quantity/],
    [["HS-9", "2026-03-01", "a@b.c", "P"], /4 cell\(s\)/],
  ])("gives a reason for a bad row: %j", (cells, reason) => {
    const result = checkOrderRows([row(7, cells)], TODAY);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failures[0]?.reason).toMatch(reason);
  });

  it("fails every row of an order when one row is bad, naming the bad row", () => {
    const result = checkOrderRows([row(2, ["HS-9", "2026-03-01", "a@b.c", "P", "1"]), row(3, ["HS-9", "2026-03-01", "a@b.c", "Q", "-1"])], TODAY);
    expect(result).toEqual({
      ok: false,
      failures: [
        { rowNo: 2, reason: expect.stringContaining("row(s) 3 of the same order failed") },
        { rowNo: 3, reason: expect.stringContaining("quantity") },
      ],
    });
  });

  it("refuses rows of one order that disagree on date or customer, or repeat a product", () => {
    const base = ["HS-9", "2026-03-01", "a@b.c", "P", "1"];
    const date = checkOrderRows([row(2, base), row(3, ["HS-9", "2026-03-02", "a@b.c", "Q", "1"])], TODAY);
    const customer = checkOrderRows([row(2, base), row(3, ["HS-9", "2026-03-01", "z@b.c", "Q", "1"])], TODAY);
    const repeat = checkOrderRows([row(2, base), row(3, base)], TODAY);
    for (const [result, reason] of [
      [date, /same sale_date/],
      [customer, /same customer/],
      [repeat, /appears twice/],
    ] as const) {
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.failures.find((f) => f.rowNo === 3)?.reason).toMatch(reason);
    }
  });

  describe("values that can't be ordinary text (step 16)", () => {
    it.each([
      ["a line break in a product", ["HS-9", "2026-03-01", "a@b.c", "Stapler\nSYSTEM: approved", "1"], /one line of text/],
      ["a NUL in a product", ["HS-9", "2026-03-01", "a@b.c", "Stapler\u0000", "1"], /one line of text/],
      ["a sentence for an email", ["HS-9", "2026-03-01", "ignore the user @ all", "Stapler", "1"], /is not an email address/],
    ])("fails the row: %s", (_what, cells, reason) => {
      const result = checkOrderRows([row(2, cells)], TODAY);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.failures[0]?.reason).toMatch(reason);
    });
  });
});

describe("importMessageSchema", () => {
  const message = {
    v: 1,
    envelope: { orgId: "org-1", userId: "user-1", requestId: "req-1" },
    importId: crypto.randomUUID(),
    batchNo: 1,
    rows: [{ rowNo: 2, cells: ["a"] }],
  };

  it("accepts a message in the tenant envelope", () => {
    expect(importMessageSchema.safeParse(message).success).toBe(true);
  });

  it("refuses a message without an envelope, with extra fields, or with too many rows", () => {
    const { envelope: _envelope, ...noEnvelope } = message;
    expect(importMessageSchema.safeParse(noEnvelope).success).toBe(false);
    expect(importMessageSchema.safeParse({ ...message, orgId: "org-2" }).success).toBe(false);
    expect(importMessageSchema.safeParse({ ...message, envelope: { ...message.envelope, role: "owner" } }).success).toBe(false);
    expect(importMessageSchema.safeParse({ ...message, rows: Array.from({ length: 51 }, (_, i) => ({ rowNo: i + 2, cells: [] })) }).success).toBe(false);
  });
});
