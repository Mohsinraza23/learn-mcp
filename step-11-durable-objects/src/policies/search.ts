// Search by meaning (19.13 to 19.15): embed the question with the same model
// the rows were embedded with, find the nearest rows by cosine distance, and
// return them with their citation, or abstain when even the nearest is not
// close enough.
//
// Every function here takes `query` from database.forTenant(tenant, ...), so
// it runs inside the transaction that set the signed-in company for
// row-level security, on whichever database the tenant router picked (shared,
// or the company's own). The SQL also filters on org_id = $1, from the same
// tenant context, as a second guard. Nothing here takes a company from input.
import type { Query } from "../db.ts";
import { type Embedder, TEST_MODEL, toPgVector, WORKERS_AI_MODEL } from "../embeddings.ts";

// The lowest similarity (1 - cosine distance) a result may have, per kind of
// search and per model. Each model spreads its scores differently, and a
// one-line rule scores differently from a one-sentence product description,
// so each pair gets its own value, tuned against the question sets in evals/
// (npm run eval:retrieval; the numbers and reasons are in NOTES.md). The test
// embedder only counts shared words, so its scores run lower.
export type SearchKind = "policy" | "product";
export const THRESHOLDS: Record<SearchKind, Record<string, number>> = {
  policy: { [WORKERS_AI_MODEL]: 0.5, [TEST_MODEL]: 0.3 },
  // bge-m3 scores even unrelated products 0.45 to 0.60 against these short
  // descriptions ("a coffee machine for the office" reaches copy paper at
  // 0.602), while the weakest right answer scored 0.612: a narrow gap, so
  // product search needs a higher bar than policies. See NOTES.md.
  product: { [WORKERS_AI_MODEL]: 0.605, [TEST_MODEL]: 0.3 },
};

export function thresholdFor(kind: SearchKind, model: string): number {
  const threshold = THRESHOLDS[kind][model];
  if (threshold === undefined) throw new Error(`No ${kind} similarity threshold is set for model ${model}.`);
  return threshold;
}

// How many results a search returns at most.
export const TOP_K = 3;

export interface PolicyHit {
  document: string;
  title: string;
  file: string;
  line: number;
  content: string;
  similarity: number;
}

// Why a search came back empty, so the tool can tell the model what to say.
//   below_threshold  nothing is close enough: the policies don't cover it
//   no_documents     the company has no policies loaded at all
//   other_model      its passages were embedded by another model, so their
//                    numbers can't be compared with the question's
export type EmptyReason = "below_threshold" | "no_documents" | "other_model";

export type SearchResult<H> =
  | { abstained: false; hits: H[]; threshold: number; model: string }
  | { abstained: true; reason: EmptyReason; hits: []; threshold: number; model: string; nearest: number | null };

const round = (n: number) => Math.round(n * 1000) / 1000;

// The k nearest passages, with their similarity, whatever it is. The search
// tool applies the threshold; the eval (scripts/eval-retrieval.ts) reads the
// raw scores to tune it.
export async function nearestPassages(query: Query, orgId: string, embedder: Embedder, question: string, k = TOP_K): Promise<PolicyHit[]> {
  const [vector] = await embedder.embed([question]);
  // ORDER BY the distance itself with a LIMIT: the form a vector index can
  // use later (19.13). The model filter keeps vectors from another model out.
  const rows = await query<Omit<PolicyHit, "similarity"> & { similarity: number }>(
    `SELECT p.document_id AS document, d.title, d.file, p.line, p.content,
            1 - (p.embedding <=> $2::vector) AS similarity
     FROM policy_passages AS p
     JOIN policy_documents AS d ON d.org_id = p.org_id AND d.document_id = p.document_id
     WHERE p.org_id = $1 AND p.embedding_model = $3
     ORDER BY p.embedding <=> $2::vector
     LIMIT $4`,
    [orgId, toPgVector(vector ?? []), embedder.model, k],
  );
  return rows.map((r) => ({ ...r, similarity: round(Number(r.similarity)) }));
}

export async function searchPolicies(query: Query, orgId: string, embedder: Embedder, question: string): Promise<SearchResult<PolicyHit>> {
  const threshold = thresholdFor("policy", embedder.model);
  const rows = await nearestPassages(query, orgId, embedder, question);
  const hits = rows.filter((r) => r.similarity >= threshold);
  if (hits.length > 0) return { abstained: false, hits, threshold, model: embedder.model };

  const nearest = rows[0]?.similarity ?? null;
  const reason = rows.length > 0 ? "below_threshold" : await whyNoRows(query, orgId, "SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1");
  return { abstained: true, reason, hits: [], threshold, model: embedder.model, nearest };
}

export interface ProductHit {
  name: string;
  category: string;
  list_price: string;
  description: string;
  similarity: number;
}

export async function nearestProducts(query: Query, orgId: string, embedder: Embedder, request: string, k = TOP_K): Promise<ProductHit[]> {
  const [vector] = await embedder.embed([request]);
  const rows = await query<ProductHit>(
    `SELECT p.name, c.name AS category, p.list_price::text AS list_price, p.description,
            1 - (p.description_embedding <=> $2::vector) AS similarity
     FROM products AS p
     JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
     WHERE p.org_id = $1 AND p.description_model = $3
     ORDER BY p.description_embedding <=> $2::vector
     LIMIT $4`,
    [orgId, toPgVector(vector ?? []), embedder.model, k],
  );
  return rows.map((r) => ({ ...r, similarity: round(Number(r.similarity)) }));
}

export async function findProducts(query: Query, orgId: string, embedder: Embedder, request: string): Promise<SearchResult<ProductHit>> {
  const threshold = thresholdFor("product", embedder.model);
  const rows = await nearestProducts(query, orgId, embedder, request);
  const hits = rows.filter((r) => r.similarity >= threshold);
  if (hits.length > 0) return { abstained: false, hits, threshold, model: embedder.model };

  const nearest = rows[0]?.similarity ?? null;
  const reason =
    rows.length > 0 ? "below_threshold" : await whyNoRows(query, orgId, "SELECT count(*)::int AS n FROM products WHERE org_id = $1 AND description_embedding IS NOT NULL");
  return { abstained: true, reason, hits: [], threshold, model: embedder.model, nearest };
}

// No row came back for this model: either there are none at all, or they
// were all embedded by another model.
async function whyNoRows(query: Query, orgId: string, countSql: string): Promise<EmptyReason> {
  const [row] = await query<{ n: number }>(countSql, [orgId]);
  return (row?.n ?? 0) > 0 ? "other_model" : "no_documents";
}
