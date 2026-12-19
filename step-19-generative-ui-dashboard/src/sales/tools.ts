import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { recoverable, toolError, TRY_AGAIN } from "../errors";
import { scopeFor } from "../scopes";
import { announceEvents } from "../events/messages";
import { createOrderWithEvents } from "../events/store";
import { type Confirm, CONFIRM_NOTE, NotConfirmed, oneLine, quoted } from "../confirm";
import { rateLimited } from "../rate-limit";
import { tenantEnvelope } from "../tenant";
import type { ToolDeps } from "../tools";
import { compareDesigns } from "./compare";
import { OrderInputError } from "./create-order";
import { describeSchema } from "./describe";
import { salesKpis } from "./kpis";
import { orderFormOptions } from "./order-form";
import { BadCursorError, listOrders, salesSummary } from "./orders";
import { answerQuestion } from "./questions";
import { WIDGETS } from "../widgets/resources";
import {
  answerBusinessQuestionInput,
  answerBusinessQuestionOutput,
  compareDesignsInput,
  compareDesignsOutput,
  createOrderInput,
  createOrderOutput,
  todayUtc,
  type CreateOrderInput,
  type CreateOrderOutput,
  describeSchemaInput,
  describeSchemaOutput,
  getSalesKpisInput,
  type GetSalesKpisInput,
  getSalesKpisOutput,
  getSalesSummaryInput,
  getSalesSummaryOutput,
  listOrdersInput,
  listOrdersOutput,
  openOrderFormInput,
  openOrderFormOutput,
  SUMMARY_GROUPS,
  type AnswerBusinessQuestionInput,
  type CompareDesignsInput,
  type DescribeSchemaInput,
  type GetSalesSummaryInput,
  type ListOrdersInput,
  type Table,
} from "./schema";

// All of these tools but one only read, and calling one twice with the same input
// gives the same answer (until the data itself changes), so the host never
// needs to ask the user before running them. open_order_form only reads too:
// it lists the choices, and the user's press of Create order in its form is
// what calls create_order. create_order writes, and has its own annotations.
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
// - runs inside recoverable(call, ...), which writes the call's one log
//   line (request, company, user, tool, outcome, duration; no inputs or
//   results), so any failure reaches the model as a tool error that says what
//   to do next, never as a raw stack trace.
export function registerSalesTools(server: McpServer, { tenant, call, confirm, database, userState, events }: ToolDeps): void {
  server.registerTool(
    "describe_schema",
    {
      scopeChallenge: scopeFor("describe_schema"),
      title: "Describe the sales database",
      description:
        "Describes how the signed-in user's sales data is organized: each table's purpose, columns, primary key, foreign keys (the links between tables) and how many rows the company has in it. Covers the normalized tables (companies, customers, categories, products, sales, sale_lines) and staging.flat_sales, the old flat spreadsheet they were built from. Use it when the user asks what data exists, how tables link, or why the design is normalized. It returns no data rows: for numbers use get_sales_kpis, get_sales_summary or answer_business_question, and for flat-versus-normalized differences use compare_designs.",
      inputSchema: describeSchemaInput,
      outputSchema: describeSchemaOutput,
      annotations: READ_ONLY,
    },
    recoverable(call, "describe_schema", TRY_AGAIN, async ({ table }: DescribeSchemaInput) => {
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
    "compare_designs",
    {
      scopeChallenge: scopeFor("compare_designs"),
      title: "Compare the flat and normalized designs",
      description:
        "Runs one question against both designs of the signed-in user's sales data, staging.flat_sales (the old spreadsheet, one row per order line with every detail repeated) and the normalized tables, then lists where the answers differ and which design problem (anomaly) caused it. Questions: total_revenue, customer_count, customer_details and product_prices. Use it when the user asks why the old spreadsheet gave wrong or inconsistent answers (for example a customer with two cities, or totals that don't match) or what normalizing fixed. For ordinary sales numbers use get_sales_summary or answer_business_question instead. Covers this company only.",
      inputSchema: compareDesignsInput,
      outputSchema: compareDesignsOutput,
      annotations: READ_ONLY,
    },
    recoverable(call, "compare_designs", TRY_AGAIN, async ({ question }: CompareDesignsInput) => {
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

  // The tools with a screen are registered with ext-apps'
  // registerAppTool: it is registerTool plus _meta.ui.resourceUri, which tells
  // a host that renders MCP Apps which ui:// widget to show with the result.
  // The handler doesn't change: it returns the same text (for the model, and
  // for clients without widgets) and structuredContent (which fills the widget).
  registerAppTool(
    server,
    "get_sales_kpis",
    {
      // Spread, because ext-apps passes it on but its type doesn't list it.
      ...{ scopeChallenge: scopeFor("get_sales_kpis") },
      title: "Show key sales figures",
      description:
        "Shows how one period went for the signed-in user's company, as cards (in AI apps that show screens; elsewhere as text): revenue, orders, units sold and average order value, each compared with the period just before. Whole months are compared with the months before them, anything else with the same number of days before. For exactly one calendar month it also shows progress against the monthly target, if one is set. Use it when the user asks how a month, quarter, week or year went, or whether sales are up or down, such as \"how did July go?\". Use other tools for these: get_sales_summary for a chart over several months, best sellers or top customers; list_orders for individual orders; answer_business_question for any other single question; get_sales_target for only the target. For a written monthly review, follow the monthly-sales-review skill. Takes from and to (YYYY-MM-DD, both included). Money is exact text in the company's own currency. Covers this company only.",
      inputSchema: getSalesKpisInput,
      outputSchema: getSalesKpisOutput,
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: WIDGETS.kpiCards.uri } },
    },
    recoverable(call, "get_sales_kpis", TRY_AGAIN, async ({ from, to }: GetSalesKpisInput) => {
      const result = await database.forTenant(tenant, (query) => salesKpis(query, tenant.orgId, from, to, todayUtc()));
      const { previous, kpis, target, unfinished } = result;
      const lines = kpis.map((k) => `- ${k.label}: ${k.value ?? "none"} (before: ${k.previous ?? "none"}${k.change_percent === null ? "" : `, change ${k.change_percent}%`})`);
      let text = `Key figures from ${from} to ${to}, compared with ${previous.from} to ${previous.to}:\n${lines.join("\n")}`;
      if (target) text += `\n- Monthly target: ${target.sold} of ${target.monthly_target} (${target.percent}%), ${target.reached ? "reached" : "not reached"}`;
      if (unfinished) text += "\nThe period isn't over yet, so it is compared with a complete one.";
      return { content: [{ type: "text" as const, text }], structuredContent: result };
    }),
  );

  registerAppTool(
    server,
    "answer_business_question",
    {
      // Spread, because ext-apps passes it on but its type doesn't list it.
      ...{ scopeChallenge: scopeFor("answer_business_question") },
      title: "Answer a business question",
      description:
        "Answers one of ten named questions about the signed-in user's company's sales, each with a fixed query, and shows the answer as figures, a bar chart or a table, whichever suits the question (in AI apps that show screens; elsewhere as text). Use it for a specific question the other sales tools don't answer: revenue by category or city, average order value, repeat customers, the largest orders, or prices that changed. Use other tools for these: get_sales_kpis for how one period went compared with the one before; get_sales_summary for a chart by month, product or customer; list_orders to find individual orders by date, customer or product. Optionally counts only sales from from to to (YYYY-MM-DD, both included). If no question fits, tell the user which ones are available instead of guessing; this tool can't run any other query, and it never accepts SQL. Money is exact text in the company's own currency. Covers this company only.",
      inputSchema: answerBusinessQuestionInput,
      outputSchema: answerBusinessQuestionOutput,
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: WIDGETS.answer.uri } },
    },
    recoverable(call, "answer_business_question", TRY_AGAIN, async ({ question, from, to, limit }: AnswerBusinessQuestionInput) => {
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

  registerAppTool(
    server,
    "list_orders",
    {
      // Spread, because ext-apps passes it on but its type doesn't list it.
      ...{ scopeChallenge: scopeFor("list_orders") },
      title: "Show orders",
      description:
        "Shows the signed-in user's company's individual orders as an interactive table (in AI apps that show screens; elsewhere as text), newest first: order number, date, customer, lines, units and total, with a button for the next page. Use it when the user wants to see, list, find or look up orders or recent sales, such as \"show me last month's orders\" or \"orders from Aisha\". Optional filters: from and to (YYYY-MM-DD, both included), customer (part of a name or email) and product (part of a product name). Every result also says how many orders match in all and their combined value, so for \"how many\" or \"how much\" questions you rarely need more than the first page. When nextCursor is not null, call again with it and the same filters for the next page. For totals, trends or best sellers use get_sales_summary (a chart) instead; for the biggest orders by value use answer_business_question with largest_orders; to enter a new order use open_order_form. Covers this company only.",
      inputSchema: listOrdersInput,
      outputSchema: listOrdersOutput,
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: WIDGETS.ordersTable.uri } },
    },
    recoverable(call, "list_orders", TRY_AGAIN, async ({ from, to, customer, product, limit, cursor }: ListOrdersInput) => {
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
      const lines = orders.map((o) => `- ${o.order_ref} ${o.sale_date} ${oneLine(o.customer)}: ${o.lines} line(s), ${o.units} unit(s), ${o.total}`);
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

  registerAppTool(
    server,
    "get_sales_summary",
    {
      // Spread, because ext-apps passes it on but its type doesn't list it.
      ...{ scopeChallenge: scopeFor("get_sales_summary") },
      title: "Chart sales",
      description: `Shows the signed-in user's company's sales totals as a bar chart (in AI apps that show screens; elsewhere as text), broken down by month, product or customer, plus the totals for the whole range. Use it when the user asks for a trend over several months, best sellers or top customers, such as "chart sales by month" or "who are my top customers". group_by: ${Object.entries(SUMMARY_GROUPS)
        .map(([name, what]) => `${name} (${what})`)
        .join("; ")}. Optionally counts only sales from from to to (YYYY-MM-DD, both included). The chart has buttons to switch between month, product and customer. Use other tools for these: get_sales_kpis for how one month or period went compared with the one before; list_orders (a table) for individual orders; answer_business_question for sales by category or city. Money is exact text in the company's own currency. Covers this company only.`,
      inputSchema: getSalesSummaryInput,
      outputSchema: getSalesSummaryOutput,
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: WIDGETS.salesChart.uri } },
    },
    recoverable(call, "get_sales_summary", TRY_AGAIN, async ({ group_by, from, to, limit }: GetSalesSummaryInput) => {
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

  registerAppTool(
    server,
    "open_order_form",
    {
      // Spread, because ext-apps passes it on but its type doesn't list it.
      ...{ scopeChallenge: scopeFor("open_order_form") },
      title: "Open the order form",
      description:
        "Opens an order-entry form (in AI apps that show screens) listing the signed-in user's company's own customers and products, where the user picks a customer, adds products and quantities, and presses Create order; the form then records it with create_order. Use it when the user wants to enter, place, add or record a new order themselves, such as \"I need to enter an order\" or \"new order for Harbor Supply\", especially when they haven't given every detail. If the user has already given the customer, every product and quantity, and confirmed, call create_order directly instead. In a client that shows no screens, its text tells you to collect the details in the chat. Takes no arguments. Covers this company only.",
      inputSchema: openOrderFormInput,
      outputSchema: openOrderFormOutput,
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: WIDGETS.orderForm.uri } },
    },
    recoverable(call, "open_order_form", TRY_AGAIN, async () => {
      const options = await database.forTenant(tenant, (query) => orderFormOptions(query, tenant.orgId));
      const { customers, products, more_customers, more_products } = options;
      const cut = more_customers || more_products ? ` Only the first ${customers.length} customers and ${products.length} products by name are listed; for others, take the details in the chat.` : "";
      // The text half: what the model reads, and all a client without
      // widgets shows. It says how to carry on without the form.
      const text =
        customers.length === 0 || products.length === 0
          ? "The order form can't be used yet: this company has no customers or no products to put on an order."
          : `Opened the order form with ${customers.length} customer(s) and ${products.length} product(s).${cut} The user fills it in and presses Create order; the form records the order itself, so don't call create_order for it. If no form is shown, ask the user for the order number, the customer's email and each product with its quantity, confirm them, then call create_order.`;
      return { content: [{ type: "text" as const, text }], structuredContent: options };
    }),
  );

  server.registerTool(
    "create_order",
    {
      scopeChallenge: scopeFor("create_order"),
      title: "Create an order",
      description:
        "Records a new order for the signed-in user's company: an order number (order_ref, unique in the company), the day (sale_date, today if left out, never in the future), an existing customer by email, and 1 to 50 lines, each an existing product by its exact catalog name and a quantity. Each line's price is the product's current list price, copied onto the order. The order and all its lines are saved together in one step, or nothing is saved. It can't create customers or products, change prices, or edit or delete orders. If a name or email isn't found, the error lists what to fix. Calling it again with the same order_ref never creates a second order. An order can't be changed or deleted afterwards. " +
        CONFIRM_NOTE +
        " If the user wants to fill in the order themselves, use open_order_form instead: its form calls this tool when they press Create order.",
      inputSchema: createOrderInput,
      outputSchema: createOrderOutput,
      // It adds data (not read-only) but never changes or removes what exists
      // (not destructive). The same order_ref can only be created once, so a
      // repeated call has no further effect (idempotent). It touches only this
      // server's own database (not open-world).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    recoverable(call, "create_order", TRY_AGAIN, rateLimited({ userState, call }, async (args: CreateOrderInput, ctx) => {
      const { order_ref, sale_date, customer_email, lines } = args;
      const order = { orderRef: order_ref, saleDate: sale_date ?? todayUtc(), customerEmail: customer_email, lines };
      let created;
      try {
        // The order and its events commit together, or not at all (step 15).
        created = await database.forTenant(
          tenant,
          async (query) => {
            const saved = await createOrderWithEvents(query, tenantEnvelope(tenant), order);
            // Asked here, before the commit, so the prices and the total in the
            // question are the ones that will be saved. Without a yes, this
            // throws and the whole transaction is rolled back.
            const answer = await confirmOrder(confirm, ctx, { tool: "create_order", args, word: order_ref }, saved, customer_email);
            if (answer) throw new NotConfirmed(answer);
            return saved;
          },
          { write: true },
        );
      } catch (error) {
        if (error instanceof NotConfirmed) return error.answer;
        // The transaction has already been rolled back: nothing was saved.
        if (error instanceof OrderInputError) return toolError(error.message);
        throw error;
      }
      // Only after the commit. This wakes the publisher and returns: webhooks
      // are sent in the background, so a slow one never holds up this call.
      await announceEvents(events.queue, tenant);
      const list = created.lines.map((l) => `- ${l.line_no}. ${oneLine(l.product)}: ${l.quantity} × ${l.unit_price} = ${l.line_total}`);
      const text = `Created order ${created.order_ref} on ${created.sale_date} for ${oneLine(created.customer)}, ${created.lines.length} line(s), total ${created.total}:\n${list.join("\n")}`;
      return { content: [{ type: "text" as const, text }], structuredContent: created };
    })),
  );
}

// The question create_order and submit_draft ask. `number` false leaves the
// order number out: submit_draft's is made up again on each call.
export function confirmOrder(
  confirm: Confirm,
  ctx: Parameters<Confirm>[0],
  what: { tool: string; args: Record<string, unknown>; word: string },
  order: CreateOrderOutput,
  customerEmail: string,
  number = true,
): ReturnType<Confirm> {
  const lines = order.lines.map((l) => `- ${quoted(l.product)}: ${l.quantity} × ${l.unit_price} = ${l.line_total}`);
  const summary = `Create ${number ? `order ${order.order_ref}` : "an order"} dated ${order.sale_date} for ${quoted(order.customer)} (${oneLine(customerEmail)}), total ${order.total}:\n${lines.join("\n")}\nOrders can't be changed or deleted afterwards.`;
  return confirm(ctx, { ...what, summary });
}

// A small table as text lines, for the text half of each result.
function asText({ columns, rows }: Table): string {
  if (rows.length === 0) return "(no rows)";
  return rows.map((row) => `- ${columns.map((c) => `${c.name} ${oneLine(String(row[c.name] ?? "none"))}`).join(", ")}`).join("\n");
}
