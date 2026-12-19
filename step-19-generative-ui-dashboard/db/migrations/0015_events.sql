-- 0015: events (step 15). Two new tables:
--   event_outbox            every event, written in the SAME transaction as the
--                           change that caused it (the transactional outbox).
--                           A rolled-back order therefore leaves no event, and
--                           a committed one can never lose its event.
--   company_sales_targets   the monthly sales target an admin sets. Reaching it
--                           sends sales.threshold_reached. Not the same as
--                           company_settings.sales_threshold, which says when
--                           ONE order counts as large.
--
-- ADDS TABLES ONLY, so the code of earlier steps, whose tests share the
-- step-08-dev branch, never notices them.

CREATE TABLE public.event_outbox (
  org_id        text        NOT NULL CHECK (org_id <> ''),
  -- The event's position in ITS COMPANY's stream: 1, 2, 3... with no gaps. The
  -- writer holds a per-company lock until it commits, so this order is also the
  -- commit order, and a reader that has seen 7 can never find a 6 later. Per
  -- company, so a position tells nobody how busy other companies are.
  seq           bigint      NOT NULL CHECK (seq > 0),
  -- What clients see as eventId, the same on every retry.
  event_id      uuid        NOT NULL DEFAULT gen_random_uuid(),
  -- What makes the event unique in its company, such as order.created:HS-2001
  -- or sales.threshold_reached:2026-12:5000.00. A second one is not added.
  event_key     text        NOT NULL CHECK (length(event_key) BETWEEN 1 AND 200),
  name          text        NOT NULL CHECK (name ~ '^[a-z_]+\.[a-z_]+$'),
  -- The small payload subscribers get (src/events/definitions.ts).
  data          jsonb       NOT NULL CHECK (jsonb_typeof(data) = 'object'),
  occurred_at   timestamptz NOT NULL DEFAULT now(),
  -- The rest of the step 7 tenant envelope: who caused it, and the request.
  user_id       text        NOT NULL CHECK (user_id <> ''),
  request_id    text        NOT NULL CHECK (request_id <> ''),
  -- Set once the event has been handed to every subscriber's delivery queue.
  published_at  timestamptz,
  PRIMARY KEY (org_id, event_id),
  UNIQUE (org_id, seq),
  UNIQUE (org_id, event_key)
);

-- The publisher looks for a company's unpublished events; there are few.
CREATE INDEX event_outbox_unpublished ON public.event_outbox (org_id, seq) WHERE published_at IS NULL;

CREATE TABLE public.company_sales_targets (
  org_id          text          PRIMARY KEY CHECK (org_id <> ''),
  -- In the company's own currency, for one calendar month (UTC).
  monthly_target  numeric(12,2) NOT NULL CHECK (monthly_target > 0),
  updated_by      text          NOT NULL,
  updated_at      timestamptz   NOT NULL DEFAULT now()
);

ALTER TABLE public.event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.event_outbox
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.company_sales_targets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_sales_targets FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.company_sales_targets
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Least privilege. An event is a record of what happened, so the Worker may
-- add one and mark it published, but never rewrite or delete one: UPDATE is
-- granted on published_at alone.
GRANT SELECT, INSERT, UPDATE (published_at) ON public.event_outbox TO stockroom_app;
GRANT SELECT, INSERT, UPDATE ON public.company_sales_targets TO stockroom_app;

-- No policy stops TRUNCATE, so nobody may use it (book lesson 19.10).
REVOKE TRUNCATE ON public.event_outbox, public.company_sales_targets FROM PUBLIC, CURRENT_USER, stockroom_app;
