-- Stockroom Inventory's business tables (step 21, instruction 4; NOTES.md,
-- section 3). Third normal form: each fact is stored once, in the table whose
-- key it depends on.
--
-- Tenant isolation, the same on every table:
-- - org_id on every row, first in every primary key, unique key and index.
-- - Foreign keys include org_id, so a row can only point at a row of the SAME
--   company: a product can't name another company's supplier even if someone
--   learns its ID.
-- - Row-level security enabled AND forced (forced: it applies to the tables'
--   owner too), with USING and WITH CHECK on app.tenant_id, which only
--   src/db.ts sets, per transaction.
-- - stockroom_app gets only the privileges the tools need. Nothing gets
--   DELETE or TRUNCATE: a cancelled order is a status, and stock history is
--   append-only.

-- ---- Suppliers -------------------------------------------------------------

CREATE TABLE public.suppliers (
  org_id          text        NOT NULL CHECK (org_id <> ''),
  supplier_id     uuid        NOT NULL DEFAULT gen_random_uuid(),
  name            text        NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  email           text        CHECK (email IS NULL OR length(email) BETWEEN 3 AND 254),
  phone           text        CHECK (phone IS NULL OR length(phone) BETWEEN 3 AND 40),
  lead_time_days  integer     NOT NULL DEFAULT 7 CHECK (lead_time_days BETWEEN 0 AND 365),
  payment_terms   text        CHECK (payment_terms IS NULL OR length(payment_terms) BETWEEN 1 AND 80),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, supplier_id)
);
-- A supplier's name is unique in its company, whatever its case, so
-- upsert_supplier can find it by name.
CREATE UNIQUE INDEX suppliers_name ON public.suppliers (org_id, lower(name));

-- ---- Products --------------------------------------------------------------

CREATE TABLE public.products (
  org_id                 text          NOT NULL CHECK (org_id <> ''),
  product_id             uuid          NOT NULL DEFAULT gen_random_uuid(),
  -- Stored in upper case, so "a4-box" and "A4-BOX" are one product.
  sku                    text          NOT NULL CHECK (sku ~ '^[A-Z0-9][A-Z0-9._-]{0,39}$'),
  name                   text          NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  unit                   text          NOT NULL DEFAULT 'each' CHECK (length(unit) BETWEEN 1 AND 20),
  unit_cost              numeric(12,2) NOT NULL CHECK (unit_cost >= 0),
  reorder_point          integer       NOT NULL DEFAULT 0 CHECK (reorder_point >= 0),
  reorder_qty            integer       NOT NULL DEFAULT 1 CHECK (reorder_qty > 0),
  preferred_supplier_id  uuid,
  active                 boolean       NOT NULL DEFAULT true,
  created_at             timestamptz   NOT NULL DEFAULT now(),
  updated_at             timestamptz   NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, preferred_supplier_id) REFERENCES public.suppliers (org_id, supplier_id)
);

-- ---- Purchase orders -------------------------------------------------------

-- The next order number of each company. One row per company, taken with
-- INSERT ... ON CONFLICT DO UPDATE ... RETURNING, which locks the row, so two
-- orders submitted at once never get the same number. A counter per company,
-- not one sequence for all: a shared sequence would tell each company how
-- many orders the others place.
CREATE TABLE public.po_counters (
  org_id       text    NOT NULL PRIMARY KEY CHECK (org_id <> ''),
  last_number  integer NOT NULL CHECK (last_number > 0)
);

CREATE TABLE public.purchase_orders (
  org_id         text        NOT NULL CHECK (org_id <> ''),
  po_id          uuid        NOT NULL DEFAULT gen_random_uuid(),
  po_number      text        NOT NULL CHECK (po_number ~ '^PO-[0-9]{5,}$'),
  supplier_id    uuid        NOT NULL,
  status         text        NOT NULL DEFAULT 'pending_approval'
                             CHECK (status IN ('pending_approval', 'approved', 'rejected', 'sent', 'received', 'cancelled')),
  note           text        CHECK (note IS NULL OR length(note) BETWEEN 1 AND 500),
  created_by     text        NOT NULL CHECK (length(created_by) BETWEEN 1 AND 200),
  submitted_at   timestamptz NOT NULL DEFAULT now(),
  decided_by     text        CHECK (decided_by IS NULL OR length(decided_by) BETWEEN 1 AND 200),
  decided_at     timestamptz,
  sent_at        timestamptz,
  expected_on    date,
  received_by    text        CHECK (received_by IS NULL OR length(received_by) BETWEEN 1 AND 200),
  received_at    timestamptz,
  cancelled_by   text        CHECK (cancelled_by IS NULL OR length(cancelled_by) BETWEEN 1 AND 200),
  cancelled_at   timestamptz,
  -- Why it ended without a delivery, as a code, never free text.
  end_reason     text        CHECK (end_reason IS NULL OR end_reason ~ '^[a-z_]{1,40}$'),
  -- The draft submission that made it: a retried submit_po_draft finds this
  -- order instead of making a second one.
  request_ref    text        NOT NULL CHECK (request_ref ~ '^[A-Za-z0-9_-]{8,80}$'),
  PRIMARY KEY (org_id, po_id),
  UNIQUE (org_id, po_number),
  UNIQUE (org_id, request_ref),
  FOREIGN KEY (org_id, supplier_id) REFERENCES public.suppliers (org_id, supplier_id),
  -- The facts each status needs, so a half-done change can't be saved.
  CHECK (status NOT IN ('approved', 'rejected', 'sent', 'received') OR (decided_by IS NOT NULL AND decided_at IS NOT NULL)),
  CHECK (status NOT IN ('sent', 'received') OR (sent_at IS NOT NULL AND expected_on IS NOT NULL)),
  CHECK (status <> 'received' OR (received_by IS NOT NULL AND received_at IS NOT NULL)),
  CHECK (status <> 'cancelled' OR (cancelled_by IS NOT NULL AND cancelled_at IS NOT NULL))
);
CREATE INDEX purchase_orders_by_status ON public.purchase_orders (org_id, status, submitted_at DESC);

CREATE TABLE public.purchase_order_lines (
  org_id      text          NOT NULL CHECK (org_id <> ''),
  po_id       uuid          NOT NULL,
  line_no     integer       NOT NULL CHECK (line_no BETWEEN 1 AND 50),
  product_id  uuid          NOT NULL,
  quantity    integer       NOT NULL CHECK (quantity BETWEEN 1 AND 100000),
  -- The price agreed on THIS order: a fact of the order, not a copy of the
  -- product's current cost, which may change later.
  unit_cost   numeric(12,2) NOT NULL CHECK (unit_cost >= 0),
  PRIMARY KEY (org_id, po_id, line_no),
  -- One line per product on an order.
  UNIQUE (org_id, po_id, product_id),
  FOREIGN KEY (org_id, po_id) REFERENCES public.purchase_orders (org_id, po_id),
  FOREIGN KEY (org_id, product_id) REFERENCES public.products (org_id, product_id)
);

-- ---- Stock movements -------------------------------------------------------

-- Append-only. Stock on hand is SUM(quantity_change) per product (the
-- stock_levels view), never a stored number that could disagree with this.
CREATE TABLE public.stock_movements (
  org_id           text        NOT NULL CHECK (org_id <> ''),
  movement_id      uuid        NOT NULL DEFAULT gen_random_uuid(),
  product_id       uuid        NOT NULL,
  quantity_change  integer     NOT NULL CHECK (quantity_change <> 0 AND abs(quantity_change) <= 1000000),
  kind             text        NOT NULL CHECK (kind IN ('receive', 'sale', 'adjust', 'count', 'write_off')),
  reason           text        CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 200),
  po_id            uuid,
  created_by       text        NOT NULL CHECK (length(created_by) BETWEEN 1 AND 200),
  created_at       timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- The caller's own reference for this movement: the same call sent twice
  -- (a retry after a timeout) is recorded once.
  request_ref      text        NOT NULL CHECK (request_ref ~ '^[A-Za-z0-9:_-]{8,120}$'),
  PRIMARY KEY (org_id, movement_id),
  UNIQUE (org_id, request_ref),
  FOREIGN KEY (org_id, product_id) REFERENCES public.products (org_id, product_id),
  FOREIGN KEY (org_id, po_id) REFERENCES public.purchase_orders (org_id, po_id),
  -- The sign each kind must have. count and adjust go either way.
  CHECK (kind NOT IN ('receive') OR quantity_change > 0),
  CHECK (kind NOT IN ('sale', 'write_off') OR quantity_change < 0)
);
CREATE INDEX stock_movements_by_product ON public.stock_movements (org_id, product_id, created_at DESC);

-- ---- Reminders the approval Workflow writes --------------------------------

CREATE TABLE public.po_reminders (
  org_id       text        NOT NULL CHECK (org_id <> ''),
  reminder_id  uuid        NOT NULL DEFAULT gen_random_uuid(),
  po_id        uuid        NOT NULL,
  kind         text        NOT NULL CHECK (kind IN ('approval_overdue', 'delivery_overdue')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  -- The Workflow raises the same open reminder again instead of adding rows.
  last_at      timestamptz NOT NULL DEFAULT now(),
  times        integer     NOT NULL DEFAULT 1 CHECK (times >= 1),
  resolved_at  timestamptz,
  PRIMARY KEY (org_id, reminder_id),
  FOREIGN KEY (org_id, po_id) REFERENCES public.purchase_orders (org_id, po_id)
);
-- At most one OPEN reminder of each kind per order.
CREATE UNIQUE INDEX po_reminders_open ON public.po_reminders (org_id, po_id, kind) WHERE resolved_at IS NULL;

-- ---- Company settings ------------------------------------------------------

-- One row per company. No row means the defaults below.
CREATE TABLE public.company_settings (
  org_id                   text    NOT NULL PRIMARY KEY CHECK (org_id <> ''),
  currency                 text    NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  approval_reminder_hours  integer NOT NULL DEFAULT 24 CHECK (approval_reminder_hours BETWEEN 1 AND 168),
  delivery_grace_days      integer NOT NULL DEFAULT 2 CHECK (delivery_grace_days BETWEEN 0 AND 30),
  updated_at               timestamptz NOT NULL DEFAULT now()
);

-- ---- Stock on hand ---------------------------------------------------------

-- security_invoker: the view runs with the CALLER's rights and row-level
-- security. Without it a view runs as its owner, and in Neon the owner
-- (neondb_owner) can bypass row-level security: the view would show every
-- company's stock. test/cross-tenant.test.ts checks this.
CREATE VIEW public.stock_levels WITH (security_invoker = true) AS
  SELECT p.org_id, p.product_id, p.sku, p.name, p.unit, p.unit_cost, p.reorder_point, p.reorder_qty,
         p.preferred_supplier_id, p.active,
         COALESCE(m.on_hand, 0)::integer AS on_hand
    FROM public.products AS p
    LEFT JOIN (
      SELECT org_id, product_id, SUM(quantity_change) AS on_hand
        FROM public.stock_movements
       GROUP BY org_id, product_id
    ) AS m ON m.org_id = p.org_id AND m.product_id = p.product_id;

-- ---- Row-level security, forced, on every table -----------------------------

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['suppliers', 'products', 'po_counters', 'purchase_orders', 'purchase_order_lines',
                           'stock_movements', 'po_reminders', 'company_settings'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON public.%I AS PERMISSIVE FOR ALL TO PUBLIC
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
    EXECUTE format('REVOKE TRUNCATE, DELETE ON public.%I FROM PUBLIC, stockroom_app', t);
  END LOOP;
END
$$;

-- ---- What the connector role may do ----------------------------------------

GRANT SELECT ON public.stock_levels TO stockroom_app;
GRANT SELECT, INSERT ON public.suppliers, public.products, public.purchase_orders, public.purchase_order_lines,
                        public.stock_movements, public.po_reminders, public.company_settings, public.po_counters
                     TO stockroom_app;
-- UPDATE only on the columns a tool changes. Keys, org_id and who created a
-- row can never be changed.
GRANT UPDATE (name, email, phone, lead_time_days, payment_terms, updated_at) ON public.suppliers TO stockroom_app;
GRANT UPDATE (name, unit, unit_cost, reorder_point, reorder_qty, preferred_supplier_id, active, updated_at) ON public.products TO stockroom_app;
GRANT UPDATE (status, decided_by, decided_at, sent_at, expected_on, received_by, received_at, cancelled_by, cancelled_at, end_reason)
  ON public.purchase_orders TO stockroom_app;
GRANT UPDATE (last_at, times, resolved_at) ON public.po_reminders TO stockroom_app;
GRANT UPDATE (currency, approval_reminder_hours, delivery_grace_days, updated_at) ON public.company_settings TO stockroom_app;
GRANT UPDATE (last_number) ON public.po_counters TO stockroom_app;
