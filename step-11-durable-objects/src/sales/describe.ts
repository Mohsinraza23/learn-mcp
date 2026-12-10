import type { ReadQuery } from "../db";
import { TABLE_NAMES, type TableName } from "./schema";

// The fixed SQL behind describe_schema. The design (tables, columns, keys) is
// read from Postgres's own catalog, so it always matches what the migrations
// built, and the purpose of each table comes from the COMMENT ON TABLE lines
// in db/migrations. The design is the same for every company; the only
// company data here is a row count per table, filtered with org_id = $1.
//
// Following the advice in practice question 9: columns, keys and links, and
// no sample rows, so the answer stays small as the schema grows.

// Each table's rows for this company. One fixed statement, no table name ever
// comes from the input.
const ROW_COUNTS = `
  SELECT 'companies' AS table_name, count(*)::int AS rows FROM companies WHERE org_id = $1
  UNION ALL SELECT 'customers',          count(*)::int FROM customers          WHERE org_id = $1
  UNION ALL SELECT 'categories',         count(*)::int FROM categories         WHERE org_id = $1
  UNION ALL SELECT 'products',           count(*)::int FROM products           WHERE org_id = $1
  UNION ALL SELECT 'sales',              count(*)::int FROM sales              WHERE org_id = $1
  UNION ALL SELECT 'sale_lines',         count(*)::int FROM sale_lines         WHERE org_id = $1
  UNION ALL SELECT 'staging.flat_sales', count(*)::int FROM staging.flat_sales WHERE org_id = $1`;

// Tables in public are shown by their bare name, the staging one with its schema.
const TABLE_LABEL = `CASE WHEN n.nspname = 'public' THEN t.relname ELSE n.nspname || '.' || t.relname END`;

const TABLES = `
  SELECT ${TABLE_LABEL} AS table_name, obj_description(t.oid, 'pg_class') AS purpose
  FROM pg_class AS t
  JOIN pg_namespace AS n ON n.oid = t.relnamespace
  WHERE t.relkind = 'r' AND ${TABLE_LABEL} = ANY($1::text[])`;

const COLUMNS = `
  SELECT ${TABLE_LABEL}                         AS table_name,
         a.attname                              AS name,
         format_type(a.atttypid, a.atttypmod)   AS type,
         a.attnotnull                           AS required,
         col_description(t.oid, a.attnum)       AS note
  FROM pg_attribute AS a
  JOIN pg_class     AS t ON t.oid = a.attrelid
  JOIN pg_namespace AS n ON n.oid = t.relnamespace
  WHERE t.relkind = 'r' AND ${TABLE_LABEL} = ANY($1::text[])
    AND a.attnum > 0 AND NOT a.attisdropped
  ORDER BY a.attnum`;

// p = primary key, f = foreign key, u = unique. pg_get_constraintdef writes
// each one as SQL, such as "FOREIGN KEY (org_id, customer_id) REFERENCES
// customers(org_id, customer_id)".
const KEYS = `
  SELECT ${TABLE_LABEL}                 AS table_name,
         c.contype                      AS kind,
         pg_get_constraintdef(c.oid)    AS definition
  FROM pg_constraint AS c
  JOIN pg_class      AS t ON t.oid = c.conrelid
  JOIN pg_namespace  AS n ON n.oid = t.relnamespace
  WHERE c.contype IN ('p', 'f', 'u') AND ${TABLE_LABEL} = ANY($1::text[])
  ORDER BY c.contype, c.conname`;

export interface TableDescription {
  name: string;
  purpose: string | null;
  rows_for_your_company: number;
  primary_key: string | null;
  foreign_keys: string[];
  unique: string[];
  columns: { name: string; type: string; required: boolean; note: string | null }[];
}

export async function describeSchema(query: ReadQuery, orgId: string, only?: TableName): Promise<TableDescription[]> {
  const names: string[] = only ? [only] : [...TABLE_NAMES];
  const counts = await query<{ table_name: string; rows: number }>(ROW_COUNTS, [orgId]);
  const tables = await query<{ table_name: string; purpose: string | null }>(TABLES, [names]);
  const columns = await query<{ table_name: string; name: string; type: string; required: boolean; note: string | null }>(COLUMNS, [names]);
  const keys = await query<{ table_name: string; kind: "p" | "f" | "u"; definition: string }>(KEYS, [names]);

  // In the fixed order of TABLE_NAMES, not the catalog's.
  return names.map((name) => {
    const own = keys.filter((k) => k.table_name === name);
    return {
      name,
      purpose: tables.find((t) => t.table_name === name)?.purpose ?? null,
      rows_for_your_company: counts.find((c) => c.table_name === name)?.rows ?? 0,
      primary_key: own.find((k) => k.kind === "p")?.definition ?? null,
      foreign_keys: own.filter((k) => k.kind === "f").map((k) => k.definition),
      unique: own.filter((k) => k.kind === "u").map((k) => k.definition),
      columns: columns.filter((c) => c.table_name === name).map(({ table_name: _, ...column }) => column),
    };
  });
}
