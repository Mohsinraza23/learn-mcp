-- 0017: plans and payments (step 20). Three new tables and one function:
--   company_plans       which plan a company is on, as Stripe last said
--   checkout_sessions   which company each Stripe Checkout session was made for
--   stripe_events       the Stripe events already handled
--   company_of_checkout the webhook's one narrow lookup
--
-- ADDS ONLY. Step 18's live server uses the same Neon branch and never reads
-- any of this, so it isn't affected.
--
-- No card, name, email or address is kept: those stay with Stripe. Its IDs
-- (cus_, sub_, cs_, evt_) name things there and open nothing without our key.

CREATE TABLE public.company_plans (
  org_id                  text        PRIMARY KEY CHECK (org_id <> ''),
  plan                    text        NOT NULL CHECK (plan IN ('free', 'pro', 'team')),
  -- Stripe's word for the subscription's state: active, past_due, canceled...
  status                  text        NOT NULL CHECK (status ~ '^[a-z_]{1,40}$'),
  stripe_customer_id      text        NOT NULL CHECK (length(stripe_customer_id) <= 255),
  stripe_subscription_id  text        NOT NULL CHECK (length(stripe_subscription_id) <= 255),
  -- When the subscription ends, if it was cancelled.
  ends_at                 timestamptz,
  -- When Stripe created the last event applied here. An older one is ignored.
  last_event_at           timestamptz NOT NULL,
  updated_at              timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.checkout_sessions (
  org_id                  text        NOT NULL CHECK (org_id <> ''),
  session_id              text        NOT NULL CHECK (session_id ~ '^cs_[A-Za-z0-9_]{1,250}$'),
  plan                    text        NOT NULL CHECK (plan IN ('pro', 'team')),
  -- The owner or admin who asked for it (their user ID).
  created_by              text        NOT NULL CHECK (created_by <> ''),
  created_at              timestamptz NOT NULL DEFAULT now(),
  -- Set when it is paid. Later events name the subscription, not the session.
  stripe_subscription_id  text        CHECK (length(stripe_subscription_id) <= 255),
  PRIMARY KEY (org_id, session_id),
  -- A session, and a subscription, belongs to one company only.
  UNIQUE (session_id),
  UNIQUE (stripe_subscription_id)
);

CREATE TABLE public.stripe_events (
  org_id       text        NOT NULL CHECK (org_id <> ''),
  event_id     text        NOT NULL CHECK (event_id ~ '^evt_[A-Za-z0-9_]{1,250}$'),
  received_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, event_id)
);

-- Row-level security, forced, as for every business table (migration 0006).
ALTER TABLE public.company_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_plans FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.company_plans
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.checkout_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.checkout_sessions
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.stripe_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stripe_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.stripe_events
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON public.company_plans TO stockroom_app;
-- Who a session belongs to never changes: only its subscription is filled in.
GRANT SELECT, INSERT ON public.checkout_sessions TO stockroom_app;
GRANT UPDATE (stripe_subscription_id) ON public.checkout_sessions TO stockroom_app;
GRANT SELECT, INSERT ON public.stripe_events TO stockroom_app;

REVOKE TRUNCATE ON public.company_plans, public.checkout_sessions, public.stripe_events FROM PUBLIC, CURRENT_USER, stockroom_app;

-- A webhook comes with no signed-in user, so no company is set and row-level
-- security hides every session. This is the one way through: given a session
-- ID, or the subscription that session started, it returns the company's ID
-- and nothing else. It runs as the owner (SECURITY DEFINER), so its search
-- path is empty and every name is written in full: no one can slip a table of
-- their own in front. The Worker calls it only after checking Stripe's
-- signature, then sets that company like any other (src/billing/webhook.ts).
CREATE FUNCTION public.company_of_checkout(wanted_session text, wanted_subscription text)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT s.org_id FROM public.checkout_sessions AS s
   WHERE s.session_id = wanted_session OR s.stripe_subscription_id = wanted_subscription
   ORDER BY (s.session_id = wanted_session) DESC NULLS LAST
   LIMIT 1
$$;
REVOKE ALL ON FUNCTION public.company_of_checkout(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.company_of_checkout(text, text) TO stockroom_app;
