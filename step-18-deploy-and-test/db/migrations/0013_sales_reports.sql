-- 0013: year-end sales reports (step 13). start_sales_report records one row
-- here and starts a generate_sales_report Workflow run whose instance ID is
-- the report_id. The Workflow's steps move the row through its statuses and
-- save the finished report; get_report_status reads it back, and
-- approve_report sends the approval event the publish step waits for.
--
-- ADDS ONE TABLE ONLY. Step 13 shares the step-10 Neon branch with steps 10 to
-- 12 (see wrangler.jsonc, "SHARED WITH STEP 10"), so this migration changes
-- and drops nothing they use: their code never reads this table.
--
-- Idempotency lives in the WHERE clauses. A Workflow step may run more than
-- once (a retry, or a replay after the engine restarts), so every update says
-- which status it moves FROM: a repeat finds the row already moved and changes
-- nothing. The report itself is written with a plain UPDATE of the same row,
-- so writing it twice leaves the same report.

CREATE TABLE public.sales_reports (
  org_id        text        NOT NULL CHECK (org_id <> ''),
  -- Also the Workflow instance ID, so the tools can find the run.
  report_id     uuid        NOT NULL,
  -- The Better Auth user ID of whoever started it: the report's owner.
  -- get_report_status shows members only their own reports (admins see the
  -- company's), and the Workflow re-checks THIS user's membership before
  -- publishing.
  started_by    text        NOT NULL CHECK (started_by <> ''),
  year          integer     NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  -- queued:            recorded; the Workflow run hasn't begun
  -- running:           reading the year's sales, month by month
  -- awaiting_approval: the report is saved and waits for an admin's approval
  -- published:         approved, re-checked and published
  -- refused:           stopped because the starter or the approver lost the right (reason)
  -- expired:           nobody approved it in time (reason)
  -- failed:            the run could not be started, or a step failed after its retries (reason)
  status        text        NOT NULL DEFAULT 'queued'
                CHECK (status IN ('queued', 'running', 'awaiting_approval', 'published', 'refused', 'expired', 'failed')),
  -- The Workflow step in progress, for get_report_status, e.g. "read month 2026-03".
  current_step  text        CHECK (length(current_step) <= 60),
  -- The finished report: totals by month, product and customer. A few KB.
  report        jsonb       CHECK (pg_column_size(report) <= 262144),
  approved_by   text,
  reason        text        CHECK (length(reason) <= 500),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  published_at  timestamptz,
  PRIMARY KEY (org_id, report_id)
);

-- At most one unfinished report per company and year, so a repeated
-- start_sales_report finds the run already going instead of starting a second.
CREATE UNIQUE INDEX sales_reports_one_open_per_year
  ON public.sales_reports (org_id, year)
  WHERE status IN ('queued', 'running', 'awaiting_approval');

-- Row-level security, forced, exactly like every other business table
-- (migration 0006): the connector sees and writes only the company set for
-- the transaction.
ALTER TABLE public.sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.sales_reports
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Least privilege: the tool inserts a report and the Workflow updates it;
-- nothing deletes one.
GRANT SELECT, INSERT, UPDATE ON public.sales_reports TO stockroom_app;

-- No policy stops TRUNCATE, so nobody may use it (book lesson 19.10).
REVOKE TRUNCATE ON public.sales_reports FROM PUBLIC, CURRENT_USER, stockroom_app;
