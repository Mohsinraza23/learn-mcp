import type { McpServer } from "@modelcontextprotocol/server";
import { recoverable, TRY_AGAIN } from "../errors";
import type { ToolDeps } from "../tools";
import { compareDesigns } from "./compare";
import { describeSchema } from "./describe";
import { answerQuestion } from "./questions";
import {
  answerBusinessQuestionInput,
  answerBusinessQuestionOutput,
  compareDesignsInput,
  compareDesignsOutput,
  describeSchemaInput,
  describeSchemaOutput,
  type AnswerBusinessQuestionInput,
  type CompareDesignsInput,
  type DescribeSchemaInput,
  type Table,
} from "./schema";

// All three tools only read, and calling one twice with the same input gives
// the same answer (until the data itself changes), so the host never needs to
// ask the user before running them.
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

// The three read-only tools over the sales database. Each one:
// - takes the company from deps.identity.orgId (the verified token), never
//   from its input, and passes it as $1 to SQL that filters on org_id = $1;
// - runs only fixed SQL written in this folder. The model picks a name from an
//   enum; it never sends SQL, and no input is ever pasted into a query;
// - runs inside database.readOnly(), one read-only transaction with time
//   limits, so a slow or cut database connection ends in an error, not a hang;
// - runs inside recoverable(), so any failure reaches the model as a tool
//   error that says what to do next, never as a raw stack trace.
export function registerSalesTools(server: McpServer, { identity, database }: ToolDeps): void {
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
    recoverable("describe_schema", TRY_AGAIN, async ({ table }: DescribeSchemaInput) => {
      const tables = await database.readOnly((query) => describeSchema(query, identity.orgId, table));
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
    recoverable("answer_business_question", TRY_AGAIN, async ({ question, from, to, limit }: AnswerBusinessQuestionInput) => {
      const range = { from: from ?? null, to: to ?? null };
      const answer = await database.readOnly((query) => answerQuestion(query, identity.orgId, question, { ...range, limit }));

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
    recoverable("compare_designs", TRY_AGAIN, async ({ question }: CompareDesignsInput) => {
      const result = await database.readOnly((query) => compareDesigns(query, identity.orgId, question));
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
}

// A small table as text lines, for the text half of each result.
function asText({ columns, rows }: Table): string {
  if (rows.length === 0) return "(no rows)";
  return rows.map((row) => `- ${columns.map((c) => `${c.name} ${row[c.name] ?? "none"}`).join(", ")}`).join("\n");
}
