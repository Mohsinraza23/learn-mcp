-- 0007: each company's settings (TENANCY.md, section 5, row 12). Read by
-- get_company_settings and written only by update_company_settings, which
-- only a company's owners and admins may call. Workers KV caches a copy under
-- org:<orgId>:settings (src/settings.ts); this table stays the source of truth.
--
-- One row per company, and no row until an admin first sets them: a company
-- that hasn't is told so plainly, never handed a default or another company's
-- values (book lessons 18.12 and 19.11).
--
-- There is no foreign key to companies, on purpose: a company that has signed
-- up but has no sales data yet (no companies row) can still set its settings.

CREATE TABLE public.company_settings (
  org_id                  text          PRIMARY KEY CHECK (org_id <> ''),
  -- An ISO 4217 code such as PKR, USD or EUR (the tool checks it is a real one).
  currency                text          NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- The month the company's fiscal year starts: 1 is January, 7 is July.
  fiscal_year_start_month smallint      NOT NULL CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  -- An order total, in the company's currency, at or above which a sale
  -- counts as a large sale.
  sales_threshold         numeric(12,2) NOT NULL CHECK (sales_threshold >= 0),
  updated_at              timestamptz   NOT NULL DEFAULT now(),
  -- The Better Auth user ID of whoever last changed them ('migration' for the
  -- demo companies below).
  updated_by              text          NOT NULL CHECK (updated_by <> '')
);

-- The same forced row-level security as every other business table (0006).
ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.company_settings
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The connector reads them and writes them (an upsert needs INSERT and
-- UPDATE), and never deletes them. Whether a caller may write is the tool's
-- admin check; which row it may write is the policy above.
GRANT SELECT, INSERT, UPDATE ON public.company_settings TO stockroom_app;

-- As in 0006: no role may TRUNCATE it, because no policy would stop that.
REVOKE TRUNCATE ON public.company_settings FROM PUBLIC, CURRENT_USER, stockroom_app;

-- The demo companies' settings. Like their sales, they reach every tenant
-- database through this migration, and the seed and test copies take them
-- along (scripts/demo-data.ts). Each insert acts for its own company, so the
-- policy is satisfied rather than skipped.
SELECT set_config('app.tenant_id', 'demo-harbor-supply', true);
INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
VALUES ('demo-harbor-supply', 'PKR', 7, 100.00, 'migration');
SELECT set_config('app.tenant_id', 'demo-cedar-grocers', true);
INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
VALUES ('demo-cedar-grocers', 'PKR', 7, 50.00, 'migration');
