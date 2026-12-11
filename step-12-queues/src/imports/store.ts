import type { Query } from "../db";

// The SQL of the imports and import_rows tables (migration 0012). Every
// function runs inside a transaction from database.forTenant(), so row-level
// security already limits it to one company; the org_id = $1 filters are the
// second guard, as in every other query of this server.

export type ImportStatus = "queued" | "running" | "done" | "refused" | "failed";

export interface ImportRecord {
  import_id: string;
  started_by: string;
  status: ImportStatus;
  total_rows: number;
  total_batches: number;
  reason: string | null;
  created_at: string;
  finished_at: string | null;
}

export async function createImport(
  query: Query,
  orgId: string,
  record: { importId: string; startedBy: string; totalRows: number; totalBatches: number },
): Promise<void> {
  await query("INSERT INTO imports (org_id, import_id, started_by, total_rows, total_batches) VALUES ($1, $2, $3, $4, $5)", [
    orgId,
    record.importId,
    record.startedBy,
    record.totalRows,
    record.totalBatches,
  ]);
}

const RECORD_COLUMNS = `import_id::text AS import_id, started_by, status, total_rows, total_batches, reason,
  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
  to_char(finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS finished_at`;

// The import, locked until the transaction ends. Two batches of one import
// that arrive at the same moment then run one after the other, so "is every
// row done?" is always answered on settled numbers, and a refusal written by
// one batch is seen by the next.
export async function lockImport(query: Query, orgId: string, importId: string): Promise<ImportRecord | null> {
  const [row] = await query<ImportRecord>(`SELECT ${RECORD_COLUMNS} FROM imports WHERE org_id = $1 AND import_id = $2 FOR UPDATE`, [orgId, importId]);
  return row ?? null;
}

// queued becomes running on the first batch; a finished import never changes.
export async function setStatus(query: Query, orgId: string, importId: string, status: ImportStatus, reason: string | null = null): Promise<void> {
  const finished = status === "done" || status === "refused" || status === "failed";
  await query(
    `UPDATE imports SET status = $3, reason = coalesce($4, reason), finished_at = CASE WHEN $5 THEN now() ELSE finished_at END
     WHERE org_id = $1 AND import_id = $2 AND status IN ('queued', 'running')`,
    [orgId, importId, status, reason, finished],
  );
}

// Which of these rows already have a result: a redelivered batch skips them.
export async function rowsAlreadyRecorded(query: Query, orgId: string, importId: string, rowNos: number[]): Promise<Set<number>> {
  const rows = await query<{ row_no: number }>("SELECT row_no FROM import_rows WHERE org_id = $1 AND import_id = $2 AND row_no = ANY($3::int[])", [
    orgId,
    importId,
    rowNos,
  ]);
  return new Set(rows.map((r) => r.row_no));
}

export type RowResult = { rowNo: number; ok: true; orderRef: string } | { rowNo: number; ok: false; reason: string };

// ON CONFLICT DO NOTHING: the primary key (org_id, import_id, row_no) is the
// last guard, so a row that somehow got a result already keeps its first one.
export async function recordRows(query: Query, orgId: string, importId: string, results: RowResult[]): Promise<void> {
  if (results.length === 0) return;
  await query(
    `INSERT INTO import_rows (org_id, import_id, row_no, ok, order_ref, reason)
     SELECT $1, $2, r.row_no, r.ok, r.order_ref, r.reason
     FROM unnest($3::int[], $4::boolean[], $5::text[], $6::text[]) AS r(row_no, ok, order_ref, reason)
     ON CONFLICT (org_id, import_id, row_no) DO NOTHING`,
    [
      orgId,
      importId,
      results.map((r) => r.rowNo),
      results.map((r) => r.ok),
      results.map((r) => (r.ok ? r.orderRef : null)),
      results.map((r) => (r.ok ? null : r.reason.slice(0, 300))),
    ],
  );
}

// Marks the import done once every row has a result.
export async function finishIfComplete(query: Query, orgId: string, importId: string): Promise<boolean> {
  const rows = await query(
    `UPDATE imports AS i SET status = 'done', finished_at = now()
     WHERE i.org_id = $1 AND i.import_id = $2 AND i.status IN ('queued', 'running')
       AND (SELECT count(*) FROM import_rows AS r WHERE r.org_id = $1 AND r.import_id = $2) >= i.total_rows
     RETURNING i.import_id`,
    [orgId, importId],
  );
  return rows.length > 0;
}

// ---- What get_import_status reads ---------------------------------------------

export interface ImportSummary extends ImportRecord {
  rows_imported: number;
  rows_failed: number;
  orders_imported: number;
}

// One of THIS user's imports in this company, or null: another user's import,
// another company's, and one that doesn't exist all read the same.
export async function readImportSummary(query: Query, orgId: string, userId: string, importId: string): Promise<ImportSummary | null> {
  const [row] = await query<ImportSummary>(
    `SELECT ${RECORD_COLUMNS},
            (SELECT count(*) FILTER (WHERE r.ok) FROM import_rows AS r WHERE r.org_id = i.org_id AND r.import_id = i.import_id)::int AS rows_imported,
            (SELECT count(*) FILTER (WHERE NOT r.ok) FROM import_rows AS r WHERE r.org_id = i.org_id AND r.import_id = i.import_id)::int AS rows_failed,
            (SELECT count(DISTINCT r.order_ref) FROM import_rows AS r WHERE r.org_id = i.org_id AND r.import_id = i.import_id AND r.ok)::int AS orders_imported
     FROM imports AS i
     WHERE i.org_id = $1 AND i.started_by = $2 AND i.import_id = $3`,
    [orgId, userId, importId],
  );
  return row ?? null;
}

// The first failed rows, and every reason with how many rows it covers, so a
// file with hundreds of the same mistake still gives a short answer.
export async function readFailures(
  query: Query,
  orgId: string,
  importId: string,
  limit: number,
): Promise<{ first: { row: number; reason: string }[]; byReason: { reason: string; rows: number }[] }> {
  const first = await query<{ row: number; reason: string }>(
    "SELECT row_no AS row, reason FROM import_rows WHERE org_id = $1 AND import_id = $2 AND NOT ok ORDER BY row_no LIMIT $3",
    [orgId, importId, limit],
  );
  // Grouped on the reason's first words, before any quoted value, so "quantity
  // "0"" and "quantity "-3"" count as one kind of mistake.
  const byReason = await query<{ reason: string; rows: number }>(
    `SELECT split_part(reason, '"', 1) AS reason, count(*)::int AS rows
     FROM import_rows WHERE org_id = $1 AND import_id = $2 AND NOT ok
     GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 5`,
    [orgId, importId],
  );
  return { first, byReason };
}
