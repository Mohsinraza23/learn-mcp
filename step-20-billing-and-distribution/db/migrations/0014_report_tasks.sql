-- 0014: sales reports as MCP tasks (step 14). generate_sales_report records
-- one sales_reports row, as start_sales_report does, plus one row here with
-- what only a task has: its period, the size question it may ask, and its
-- cancellation. The task ID is the report_id, which is also the Workflow
-- instance ID.
--
-- ADDS ONE TABLE ONLY, so the code of earlier steps, whose tests share the
-- step-08-dev branch, never notices it. A report with no row here was started
-- by start_sales_report and is not a task.

CREATE TABLE public.report_tasks (
  org_id        text        NOT NULL CHECK (org_id <> ''),
  task_id       uuid        NOT NULL,
  -- The months the report covers, both included, as YYYY-MM.
  from_month    text        NOT NULL CHECK (from_month ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  to_month      text        NOT NULL CHECK (to_month ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  -- The question a report of more than a year asks before it is built.
  -- none:      not asked (or not asked yet)
  -- waiting:   asked; the task is input_required and the run is in waitForEvent
  -- accepted:  the starter said yes
  -- closed:    they said no, did not answer in time, or lost their membership
  input_state   text        NOT NULL DEFAULT 'none' CHECK (input_state IN ('none', 'waiting', 'accepted', 'closed')),
  -- How many orders the period holds: the size the question states.
  order_count   integer     CHECK (order_count >= 0),
  -- Set once, when the task is cancelled; the reason is on sales_reports.
  cancelled_at  timestamptz,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, task_id),
  FOREIGN KEY (org_id, task_id) REFERENCES public.sales_reports (org_id, report_id) ON DELETE CASCADE,
  CHECK (from_month <= to_month)
);

-- Row-level security, forced, exactly like every other business table.
ALTER TABLE public.report_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.report_tasks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.report_tasks
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Least privilege: the tool inserts a task and the run updates it; nothing
-- deletes one.
GRANT SELECT, INSERT, UPDATE ON public.report_tasks TO stockroom_app;

-- No policy stops TRUNCATE, so nobody may use it (book lesson 19.10).
REVOKE TRUNCATE ON public.report_tasks FROM PUBLIC, CURRENT_USER, stockroom_app;
