-- 0016: the audit log (step 16). One new table:
--   audit_log   who used which tool, when, and how it went; and what each
--               background job did in a user's name, or in a service's.
--
-- It holds no inputs, results, names, emails, tokens or secrets: an actor is
-- an ID, and detail is a short code the server chose (src/audit.ts).
--
-- ADDS A TABLE ONLY, so earlier steps, which share these branches, never
-- notice it.

CREATE TABLE public.audit_log (
  org_id       text        NOT NULL CHECK (org_id <> ''),
  -- Random, not a counter: a counter shared by every company would tell each
  -- one how busy the others are.
  entry_id     uuid        NOT NULL DEFAULT gen_random_uuid(),
  at           timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- A user ID, or service:<name> for a job with no person behind it.
  actor        text        NOT NULL CHECK (length(actor) BETWEEN 1 AND 200),
  -- The tool's name, or job:<name>.
  action       text        NOT NULL CHECK (action ~ '^[a-z][a-z0-9_:-]{0,79}$'),
  outcome      text        NOT NULL CHECK (outcome IN ('ok', 'refused', 'failed', 'asked', 'rejected')),
  -- A code such as confirmed_by_form. The pattern keeps free text out.
  detail       text        CHECK (detail ~ '^[a-z_]{1,40}$'),
  request_id   text        NOT NULL CHECK (length(request_id) BETWEEN 1 AND 200),
  duration_ms  integer     CHECK (duration_ms >= 0),
  PRIMARY KEY (org_id, entry_id)
);

-- Newest first, a page at a time.
CREATE INDEX audit_log_newest ON public.audit_log (org_id, at DESC, entry_id DESC);

ALTER TABLE public.audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_log FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.audit_log
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Add and read. No UPDATE and no DELETE, so a record can't be changed or
-- removed by the Worker, whatever a tool is tricked into doing.
GRANT SELECT, INSERT ON public.audit_log TO stockroom_app;

-- No policy stops TRUNCATE, so nobody may use it (book lesson 19.10).
REVOKE TRUNCATE ON public.audit_log FROM PUBLIC, CURRENT_USER, stockroom_app;
