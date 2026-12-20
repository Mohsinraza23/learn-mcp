// Custom spans (step 17): named, timed blocks in a request's trace, around the
// work Cloudflare can't name for us: a tool call, a company's transaction, a
// queue message, a report's step. Cloudflare adds its own spans for D1, KV,
// Durable Objects and fetch, and nests them inside these.
//
// The runtime's tracer comes from "cloudflare:workers", which only exists in
// the Worker. src/db.ts uses this file and also runs in Node, for the migration
// scripts, so this file imports nothing: src/index.ts hands the tracer over
// when the Worker starts. Without one, traced() just does the work.

// What may go on a span: IDs, counts, names and outcomes. Never a tool's input
// or result, SQL, an email address, a URL or an error's text. Traces are read
// by people outside the company, the same as logs.
export type SpanAttributes = Record<string, string | number | boolean | undefined>;

// The parts of the runtime's Span and Tracing this file uses.
export interface SpanLike {
  setAttributes(attributes: SpanAttributes): unknown;
  setStatus(status: { code: "error" }): unknown;
}
export interface Tracer {
  enterSpan<T>(name: string, work: (span: SpanLike) => T): T;
}

let tracer: Tracer | null = null;
export function setTracer(next: Tracer | null): void {
  tracer = next;
}

const NO_SPAN: SpanLike = { setAttributes: () => {}, setStatus: () => {} };

// Runs `work` inside a span and gives back exactly what it gives back, errors
// included. A failure puts only the error's kind on the span. The error itself
// is carried past enterSpan() and thrown again outside it, so the runtime
// never sees its message, which for Postgres can quote a row.
export async function traced<T>(name: string, attributes: SpanAttributes, work: (span: SpanLike) => Promise<T>): Promise<T> {
  if (!tracer) return work(NO_SPAN);
  type Settled = { ok: true; value: T } | { ok: false; error: unknown };
  const settled = await tracer.enterSpan(name, async (span): Promise<Settled> => {
    span.setAttributes(attributes);
    try {
      return { ok: true, value: await work(span) };
    } catch (error) {
      span.setAttributes({ "error.type": kindOf(error) });
      span.setStatus({ code: "error" });
      return { ok: false, error };
    }
  });
  if (settled.ok) return settled.value;
  throw settled.error;
}

// "23505" for a Postgres error, otherwise the class, such as DatabaseTimeoutError.
function kindOf(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : error.constructor.name;
}
