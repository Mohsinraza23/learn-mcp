// Stores a policy document and its passages for ONE company, inside a
// transaction that already has that company set (src/db.ts forTenant, or the
// owner's scripts with setTenant). Every row is written with org_id = the
// company the transaction acts for, so row-level security's WITH CHECK
// refuses anything else.
//
// Replacing a document is delete-then-insert in the caller's transaction:
// the old passages go with the old document (ON DELETE CASCADE), so a search
// never sees half of one version and half of the other.
//
// Its imports carry .ts so Node (npm run embed) can run it as well as the Worker.
import type { Query } from "../db.ts";
import { type Embedder, toPgVector } from "../embeddings.ts";
import { type SplitDocument, textToEmbed } from "./split.ts";

export interface PolicyDocumentInput {
  documentId: string;
  file: string;
  // SHA-256 of the document's text, hex.
  contentHash: string;
  document: SplitDocument;
}

export interface StoreResult {
  documentId: string;
  passages: number;
  // false when the same text was already stored by the same model.
  changed: boolean;
}

export async function storePolicyDocument(query: Query, orgId: string, input: PolicyDocumentInput, embedder: Embedder): Promise<StoreResult> {
  const { documentId, file, contentHash, document } = input;

  // Unchanged text, embedded by the same model: nothing to do, and no
  // embedding calls spent.
  const [current] = await query<{ content_hash: string; models: string[] }>(
    `SELECT d.content_hash,
            coalesce(array_agg(DISTINCT p.embedding_model) FILTER (WHERE p.embedding_model IS NOT NULL), '{}') AS models
     FROM policy_documents AS d
     LEFT JOIN policy_passages AS p ON p.org_id = d.org_id AND p.document_id = d.document_id
     WHERE d.org_id = $1 AND d.document_id = $2
     GROUP BY d.content_hash`,
    [orgId, documentId],
  );
  if (current && current.content_hash === contentHash && current.models.length === 1 && current.models[0] === embedder.model) {
    return { documentId, passages: document.passages.length, changed: false };
  }

  // Embed first, so a failed call leaves the stored version untouched.
  const vectors = await embedder.embed(document.passages.map((p) => textToEmbed(document.title, p)));

  await query("DELETE FROM policy_documents WHERE org_id = $1 AND document_id = $2", [orgId, documentId]);
  await query(
    "INSERT INTO policy_documents (org_id, document_id, title, file, content_hash) VALUES ($1, $2, $3, $4, $5)",
    [orgId, documentId, document.title, file, contentHash],
  );
  // One INSERT for every passage: the rows go in as one JSON array.
  const rows = document.passages.map((p, i) => ({ line: p.line, content: p.content, embedding: toPgVector(vectors[i] ?? []) }));
  await query(
    `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
     SELECT $1, $2, r.line, r.content, r.embedding::vector, $4
     FROM json_to_recordset($3::json) AS r(line integer, content text, embedding text)`,
    [orgId, documentId, JSON.stringify(rows), embedder.model],
  );
  return { documentId, passages: rows.length, changed: true };
}

// Embeds the company's product descriptions that have no embedding yet, or
// one from another model. Returns how many it embedded.
export async function embedProductDescriptions(query: Query, orgId: string, embedder: Embedder): Promise<number> {
  const products = await query<{ product_id: number; description: string }>(
    `SELECT product_id, description FROM products
     WHERE org_id = $1 AND description IS NOT NULL
       AND (description_model IS DISTINCT FROM $2 OR description_embedding IS NULL)
     ORDER BY product_id`,
    [orgId, embedder.model],
  );
  if (products.length === 0) return 0;
  const vectors = await embedder.embed(products.map((p) => p.description));
  const rows = products.map((p, i) => ({ product_id: p.product_id, embedding: toPgVector(vectors[i] ?? []) }));
  await query(
    `UPDATE products AS p
     SET description_embedding = r.embedding::vector, description_model = $3
     FROM json_to_recordset($2::json) AS r(product_id integer, embedding text)
     WHERE p.org_id = $1 AND p.product_id = r.product_id`,
    [orgId, JSON.stringify(rows), embedder.model],
  );
  return rows.length;
}
