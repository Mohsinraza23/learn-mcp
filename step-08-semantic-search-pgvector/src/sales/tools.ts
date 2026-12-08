import type { McpServer } from "@modelcontextprotocol/server";
import { recoverable, toolError, TRY_AGAIN } from "../errors";
import type { ToolDeps } from "../tools";
import { compareDesigns } from "./compare";
import { createOrder, OrderInputError } from "./create-order";
import { describeSchema } from "./describe";
import { BadCursorError, listOrders, salesSummary } from "./orders";
import { answerQuestion } from "./questions";
import {
  answerBusinessQuestionInput,
  answerBusinessQuestionOutput,
  compareDesignsInput,
  compareDesignsOutput,
  createOrderInput,
  createOrderOutput,
  todayUtc,
  type CreateOrderInput,
  describeSchemaInput,
  describeSchemaOutput,
  getSalesSummaryInput,
  getSalesSummaryOutput,
  listOrdersInput,
  listOrdersOutput,
  SUMMARY_GROUPS,
  type AnswerBusinessQuestionInput,
  type CompareDesignsInput,
  type DescribeSchemaInput,
  type GetSalesSummaryInput,
  type ListOrdersInput,
  type Table,
} from "./schema";

// Five of the six tools only read, and calling one twice with the same input
// gives the same answer (until the data itself changes), so the host never
// needs to ask the user before running them. create_order writes, and has its
// own annotations below.
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

// The tools over the sales database. Each one:
// - takes the company from deps.tenant.orgId (the verified token), never
//   from its input, and passes it as $1 to SQL that filters on org_id = $1;
// - runs only fixed SQL written in this folder. The model picks a name from an
//   enum; it never sends SQL, and no input is ever pasted into a query;
// - runs inside database.forTenant(tenant, ...): one transaction, with time
//   limits, that sets the company for row-level security from the same
//   tenant context. Read-only for the read tools; read-write for
//   create_order, whose writes all commit together or not at all. The
//   org_id = $1 filters stay as a second guard: the database filters even if
//   a query forgets, and the query filters even if a policy is wrong;
// - runs inside recoverable(tenant, ...), which writes the call's one log
//   line (request, company, user, tool, outcome, duration; no inputs or
//   results), so any failure reaches the model as a tool error that says what
//   to do next, never as a raw stack trace.
export function registerSalesTools(server: McpServer, { tenant, database }: ToolDeps): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describes how the signed-in user's sales data is organized: each table's purpose, columns, primary key, foreign keys (the links between tables) and how many rows the company has in it. Covers the normalized tables (companies, customers, categories, products, sales, sale_lines) and staging.flat_sales, the old flat spreadsheet they were built from. Use it when the user asks what data exists, how tables link, or why the design is normalized. It returns no data rows: for numbers use answer_business_question, and for flat-versus-normalized differences use compare_designs.",
      inputSchema: describeSchemaInput,
      outputSchema: describeSchemaOutput,
      annotations: READ_ONLY,
    },
    recoverable(tenant, "describe_schema", TRY_AGAIN, async ({ table }: DescribeSchemaInput) => {
      const tables = await database.forTenant(tenant, (query) => describeSchema(query, tenant.orgId, table));
      const text = tables
        .map((t) => {
          const links = t.foreign_keys.length > 0 ? `\n  links: ${t.foreign_keys.join("; ")}` : "";
          return `${t.name} (${t.rows_for_your_company} row(s) for your company): ${t.purpose ?? ""}\n  columns: ${t.columns.map((c) => c.name).join(", ")}\n  key: ${t.primary_key ?? "none"}${links}`;
        })
        .join("\n");
      return { content: [{ type: "text" as const, text }], structuredContent: { tables } };
    }),
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a business question",
      description:
        "Answers one of ten named questions about the signed-in user's company's sales, such as monthly_revenue, top_products or best_customers, each with a fixed query over the normalized tables. Optionally counts only sales from from to to (YYYY-MM-DD, both included). Use it for any question about sales numbers: pick the named question that fits best. If none fits, tell the user which questions are available instead of guessing; this tool can't run any other query, and it never accepts SQL. Money is exact text in the company's own currency. Covers this company only.",
      inputSchema: answerBusinessQuestionInput,
      outputSchema: answerBusinessQuestionOutput,
      annotations: READ_ONLY,
    },
    recoverable(tenant, "answer_business_question", TRY_AGAIN, async ({ question, from, to, limit }: AnswerBusinessQuestionInput) => {
      const range = { from: from ?? null, to: to ?? null };
      const answer = await database.forTenant(tenant, (query) => answerQuestion(query, tenant.orgId, question, { ...range, limit }));

      const scope = from || to ? ` from ${from ?? "the first sale"} to ${to ?? "the latest sale"}` : "";
      let text = answer.rows.length === 0 && answer.empty ? answer.empty : `${answer.title}${scope}:\n${asText(answer)}`;
      if (answer.truncated) text += `\nOnly the first ${limit} row(s) are shown. Ask again with a bigger limit (up to 50) or a shorter range.`;

      const { title, columns, rows, truncated } = answer;
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: { question, title, ...range, columns, rows, truncated },
      };
    }),
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat and normalized designs",
      description:
        "Runs one question against both designs of the signed-in user's sales data, staging.flat_sales (the old spreadsheet, one row per order line with every detail repeated) and the normalized tables, then lists where the answers differ and which design problem (anomaly) caused it. Questions: total_revenue, customer_count, customer_details and product_prices. Use it when the user asks why the old spreadsheet gave wrong or inconsistent answers (for example a customer with two cities, or totals that don't match) or what normalizing fixed. For ordinary sales numbers use answer_business_question instead. Covers this company only.",
      inputSchema: compareDesignsInput,
      outputSchema: compareDesignsOutput,
      annotations: READ_ONLY,
    },
    recoverable(tenant, "compare_designs", TRY_AGAIN, async ({ question }: CompareDesignsInput) => {
      const result = await database.forTenant(tenant, (query) => compareDesigns(query, tenant.orgId, question));
      const differences =
        result.differences.length > 0
          ? result.differences.map((d) => `- ${d}`).join("\n")
          : result.flat.rows.length === 0 && result.normalized.rows.length === 0
            ? "- Nothing to compare: neither design has data for this question."
            : "- The two designs agree on this question for this company.";
      const text = `${result.title}\nFlat spreadsheet:\n${asText(result.flat)}\nNormalized tables:\n${asText(result.normalized)}\nDifferences:\n${differences}\nAnomaly: ${result.anomaly}\nHow normalizing fixes it: ${result.explanation}`;
      return { content: [{ type: "text" as const, text }], structuredContent: result };
    }),
  );

  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "Lists the signed-in user's company's orders a page at a time, newest first: order number, date, customer, number of lines, units and total. Optional filters: from and to (YYYY-MM-DD, both included), customer (part of a name or email) and product (part of a product name). Every result also says how many orders match in all and their combined value, so for \"how many\" or \"how much\" questions you rarely need more than the first page. When nextCursor is not null, call again with it and the same filters for the next page. For totals by month, product or customer use get_sales_summary instead. Covers this company only.",
      inputSchema: listOrdersInput,
      outputSchema: listOrdersOutput,
      annotations: READ_ONLY,
    },
    recoverable(tenant, "list_orders", TRY_AGAIN, async ({ from, to, customer, product, limit, cursor }: ListOrdersInput) => {
      const filters = { from: from ?? null, to: to ?? null, customer: customer ?? null, product: product ?? null };
      let result;
      try {
        result = await database.forTenant(tenant, (query) => listOrders(query, tenant, filters, { limit, cursor: cursor ?? null }));
      } catch (error) {
        if (error instanceof BadCursorError) {
          return toolError(
            "cursor is not one list_orders gave to you in this connection (it may have been cut short or changed, or come from another user or company). Call list_orders again without cursor to start from the newest order.",
          );
        }
        throw error;
      }

      const { orders, matching, nextCursor } = result;
      const lines = orders.map((o) => `- ${o.order_ref} ${o.sale_date} ${o.customer}: ${o.lines} line(s), ${o.units} unit(s), ${o.total}`);
      let text =
        matching.orders === 0
          ? "No orders match these filters."
          : orders.length === 0
            ? `No more orders. All ${matching.orders} matching order(s) have been listed.`
            : `${orders.length} order(s) on this page, newest first. ${matching.orders} order(s) match in all, worth ${matching.revenue}.\n${lines.join("\n")}`;
      if (nextCursor) text += `\nMore orders exist: call list_orders with cursor "${nextCursor}" and the same filters.`;
      return { content: [{ type: "text" as const, text }], structuredContent: result };
    }),
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Summarize sales",
      description: `Totals of the signed-in user's company's sales, broken down by month, product or customer, plus the totals for the whole range. group_by: ${Object.entries(SUMMARY_GROUPS)
        .map(([name, what]) => `${name} (${what})`)
        .join("; ")}. Optionally counts only sales from from to to (YYYY-MM-DD, both included). Use it for "how are sales going", "best sellers" or "top customers" questions; use list_orders to see individual orders. Money is exact text in the company's own currency. Covers this company only.`,
      inputSchema: getSalesSummaryInput,
      outputSchema: getSalesSummaryOutput,
      annotations: READ_ONLY,
    },
    recoverable(tenant, "get_sales_summary", TRY_AGAIN, async ({ group_by, from, to, limit }: GetSalesSummaryInput) => {
      const range = { from: from ?? null, to: to ?? null };
      const { breakdown, totals } = await database.forTenant(tenant, (query) => salesSummary(query, tenant.orgId, group_by, { ...range, limit }));

      const scope = from || to ? ` from ${from ?? "the first sale"} to ${to ?? "the latest sale"}` : "";
      let text =
        totals.orders === 0
          ? `No sales${scope}, so there is nothing to summarize.`
          : `${breakdown.title}${scope}. In all: ${totals.orders} order(s), ${totals.units} unit(s), ${totals.revenue}.\n${asText(breakdown)}`;
      if (breakdown.truncated) text += `\nOnly the first ${limit} group(s) are shown; the totals include the rest. Ask again with a bigger limit (up to 50) or a shorter range.`;

      const { title, columns, rows, truncated } = breakdown;
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: { group_by, title, ...range, columns, rows, totals, truncated },
      };
    }),
  );

  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Records a new order for the signed-in user's company: an order number (order_ref, unique in the company), the day (sale_date, today if left out, never in the future), an existing customer by email, and 1 to 50 lines, each an existing product by its exact catalog name and a quantity. Each line's price is the product's current list price, copied onto the order. The order and all its lines are saved together in one step, or nothing is saved. It can't create customers or products, change prices, or edit or delete orders. If a name or email isn't found, the error lists what to fix. Calling it again with the same order_ref never creates a second order. Confirm the order's details with the user before calling it.",
      inputSchema: createOrderInput,
      outputSchema: createOrderOutput,
      // It adds data (not read-only) but never changes or removes what exists
      // (not destructive). The same order_ref can only be created once, so a
      // repeated call has no further effect (idempotent). It touches only this
      // server's own database (not open-world).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    recoverable(tenant, "create_order", TRY_AGAIN, async ({ order_ref, sale_date, customer_email, lines }: CreateOrderInput) => {
      const order = { orderRef: order_ref, saleDate: sale_date ?? todayUtc(), customerEmail: customer_email, lines };
      let created;
      try {
        created = await database.forTenant(tenant, (query) => createOrder(query, tenant.orgId, order), { write: true });
      } catch (error) {
        // The transaction has already been rolled back: nothing was saved.
        if (error instanceof OrderInputError) return toolError(error.message);
        throw error;
      }
      const list = created.lines.map((l) => `- ${l.line_no}. ${l.product}: ${l.quantity} × ${l.unit_price} = ${l.line_total}`);
      const text = `Created order ${created.order_ref} on ${created.sale_date} for ${created.customer}, ${created.lines.length} line(s), total ${created.total}:\n${list.join("\n")}`;
      return { content: [{ type: "text" as const, text }], structuredContent: created };
    }),
  );
}

// A small table as text lines, for the text half of each result.
function asText({ columns, rows }: Table): string {
  if (rows.length === 0) return "(no rows)";
  return rows.map((row) => `- ${columns.map((c) => `${c.name} ${row[c.name] ?? "none"}`).join(", ")}`).join("\n");
}
