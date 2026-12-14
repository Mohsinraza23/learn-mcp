-- 0012: bulk order imports (step 12). bulk_import_orders records one row in
-- imports and sends the CSV rows to a queue in batches; the Worker's queue
-- consumer (src/imports/consumer.ts) writes the orders and records one
-- import_rows row per CSV row: imported, or failed with a reason.
-- get_import_status reads both tables back.
--
-- ADDS TABLES ONLY. Step 12 shares the step-10 Neon branch with steps 10 and
-- 11 (see wrangler.jsonc, "SHARED WITH STEP 10"), so this migration changes
-- and drops nothing they use: their code never reads these tables.
--
-- Idempotency lives in the keys. A queue delivers each message at least once,
-- so the consumer may see the same batch twice. (org_id, import_id, row_no)
-- is the primary key of import_rows, and the consumer writes an order and its
-- rows' results in ONE transaction, skipping rows that already have a result:
-- a repeated batch finds its rows done and writes nothing.

CREATE TABLE public.imports (
  org_id         text        NOT NULL CHECK (org_id <> ''),
  import_id      uuid        NOT NULL,
  -- The Better Auth user ID of whoever started it. get_import_status shows a
  -- user only their own imports, and the consumer re-checks THIS user's
  -- membership and role before writing each batch.
  started_by     text        NOT NULL CHECK (started_by <> ''),
  -- queued:   batches sent, none consumed yet
  -- running:  at least one batch consumed
  -- done:     every row has a result (imported or failed)
  -- refused:  stopped because the user lost the right to import (reason below)
  -- failed:   the batches could not all be queued (reason below)
  status         text        NOT NULL DEFAULT 'queued'
                 CHECK (status IN ('queued', 'running', 'done', 'refused', 'failed')),
  total_rows     integer     NOT NULL CHECK (total_rows BETWEEN 1 AND 2000),
  total_batches  integer     NOT NULL CHECK (total_batches BETWEEN 1 AND 2000),
  reason         text        CHECK (length(reason) <= 500),
  created_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz,
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE public.import_rows (
  org_id     text    NOT NULL,
  import_id  uuid    NOT NULL,
  -- The CSV row number, counting the header as row 1, as a spreadsheet shows it.
  row_no     integer NOT NULL CHECK (row_no BETWEEN 2 AND 2001),
  ok         boolean NOT NULL,
  -- The order this row became part of, when it was imported.
  order_ref  text    CHECK (length(order_ref) <= 40),
  -- Why it failed. Written by the server, never copied from the CSV, except
  -- short quoted values the user needs to find the mistake.
  reason     text    CHECK (length(reason) <= 300),
  CHECK (ok = (reason IS NULL)),
  PRIMARY KEY (org_id, import_id, row_no),
  -- The company is part of the link, so a row can only belong to an import of
  -- its own company.
  FOREIGN KEY (org_id, import_id) REFERENCES public.imports (org_id, import_id) ON DELETE CASCADE
);

-- Row-level security, forced, exactly like every other business table
-- (migration 0006): the connector sees and writes only the company set for
-- the transaction.
ALTER TABLE public.imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.imports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.imports
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_rows FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.import_rows
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Least privilege: the tool inserts an import and the consumer updates its
-- status; row results are only ever added, never changed or deleted.
GRANT SELECT, INSERT, UPDATE ON public.imports TO stockroom_app;
GRANT SELECT, INSERT ON public.import_rows TO stockroom_app;

-- No policy stops TRUNCATE, so nobody may use it (book lesson 19.10).
REVOKE TRUNCATE ON public.imports FROM PUBLIC, CURRENT_USER, stockroom_app;
REVOKE TRUNCATE ON public.import_rows FROM PUBLIC, CURRENT_USER, stockroom_app;
