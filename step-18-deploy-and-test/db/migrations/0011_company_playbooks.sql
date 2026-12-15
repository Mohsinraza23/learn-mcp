-- 0011: each company's playbook (step 10): its sales targets, product terms
-- and sign-off steps. The server builds the company-playbook skill from this
-- row for the caller's company only (src/skills/company-playbook.ts), and only
-- update_company_playbook, which only owners and admins may call, writes it.
-- Workers KV caches a copy under org:<orgId>:playbook (src/playbook.ts); this
-- table stays the source of truth.
--
-- Plain data, never instructions: each item is one line of text an admin
-- typed. The skill shows every item quoted under a "Company data" heading and
-- tells the model to treat it as facts to check against, not as orders.
--
-- One row per company, and no row until an admin first saves one: a company
-- without a playbook simply isn't offered the skill, never handed another
-- company's or a made-up one.
--
-- The tool checks each item (one line, 1 to 200 characters, no control
-- characters). These checks are the database's own backstop on the sizes, so
-- a bug in the tool still can't store a huge playbook.

CREATE TABLE public.company_playbooks (
  org_id         text        PRIMARY KEY CHECK (org_id <> ''),
  sales_targets  text[]      NOT NULL DEFAULT '{}'
                 CHECK (cardinality(sales_targets) <= 5 AND length(array_to_string(sales_targets, '')) <= 1000),
  product_terms  text[]      NOT NULL DEFAULT '{}'
                 CHECK (cardinality(product_terms) <= 8 AND length(array_to_string(product_terms, '')) <= 1600),
  sign_off_steps text[]      NOT NULL DEFAULT '{}'
                 CHECK (cardinality(sign_off_steps) <= 6 AND length(array_to_string(sign_off_steps, '')) <= 1200),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  -- The Better Auth user ID of whoever last changed it ('migration' for the
  -- demo companies below).
  updated_by     text        NOT NULL CHECK (updated_by <> '')
);

-- The same forced row-level security as every other business table (0006).
ALTER TABLE public.company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_playbooks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.company_playbooks
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The connector reads it and upserts it, and never deletes it. Whether a
-- caller may write is the tool's admin check; which row is the policy above.
GRANT SELECT, INSERT, UPDATE ON public.company_playbooks TO stockroom_app;

-- As in 0006: no role may TRUNCATE it, because no policy would stop that.
REVOKE TRUNCATE ON public.company_playbooks FROM PUBLIC, CURRENT_USER, stockroom_app;

-- The demo companies' playbooks, so every business table has demo rows and the
-- seed and test copies take them along (scripts/demo-data.ts). Each insert
-- acts for its own company, so the policy is satisfied rather than skipped.
SELECT set_config('app.tenant_id', 'demo-harbor-supply', true);
INSERT INTO public.company_playbooks (org_id, sales_targets, product_terms, sign_off_steps, updated_by)
VALUES (
  'demo-harbor-supply',
  ARRAY['Monthly revenue of at least PKR 1,500', 'At least 3 orders a month from repeat customers'],
  ARRAY['Office supplies ship within 2 working days', 'Copy paper is sold by the ream only'],
  ARRAY['Orders over the large-sale threshold need the sales lead''s approval', 'Discounts above 10 percent need the owner''s approval'],
  'migration'
);
SELECT set_config('app.tenant_id', 'demo-cedar-grocers', true);
INSERT INTO public.company_playbooks (org_id, sales_targets, product_terms, sign_off_steps, updated_by)
VALUES (
  'demo-cedar-grocers',
  ARRAY['Monthly revenue of at least PKR 800', 'Grow rice sales month on month'],
  ARRAY['Fresh produce is never returned once delivered', 'Rice and oil are sold in sealed packs only'],
  ARRAY['Credit for a new customer needs the store manager''s approval'],
  'migration'
);
