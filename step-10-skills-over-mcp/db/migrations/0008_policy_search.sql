-- 0008: search by meaning (book lessons 19.13 to 19.16). Policies are split
-- into passages, one per numbered rule, and each passage is stored with its
-- embedding: 1,024 numbers from bge-m3 (field guide F4) that place texts with
-- similar meaning close together. Products get a one-sentence description
-- and an embedding of it, so find_products can search them by meaning too.
--
-- The vectors live in the same database, the same tables design and under
-- the same forced row-level security as every other business row, so search
-- by meaning adds no new way for one company to see another's documents.
-- `npm run db:migrate:all:<branch>` applies this to the shared database and to
-- every dedicated tenant database (src/tenant-databases.ts).

-- ---- 1. pgvector ------------------------------------------------------------
--
-- Installed per database, so each tenant database gets its own. Neon ships it
-- on every plan. It adds the vector type and the distance operators; we use
-- cosine distance (<=>), where 0 means "same meaning direction".
CREATE EXTENSION IF NOT EXISTS vector;

-- Migration 0006 took EXECUTE on new functions away from everyone by default,
-- so the connector role must be given the extension's functions on purpose:
-- the vector type's input and output, and the operators (<=> is a function
-- underneath). Only functions that belong to the vector extension, found
-- through pg_depend; none of them is SECURITY DEFINER (test/isolation-gaps
-- checks that the connector can call no such function).
DO $$
DECLARE
  f regprocedure;
BEGIN
  FOR f IN
    SELECT p.oid::regprocedure
    FROM pg_depend AS d
    JOIN pg_extension AS e ON e.oid = d.refobjid AND e.extname = 'vector'
    JOIN pg_proc AS p ON p.oid = d.objid
    WHERE d.classid = 'pg_proc'::regclass AND d.deptype = 'e'
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO stockroom_app', f);
  END LOOP;
END
$$;

-- ---- 2. Policy documents and their passages ---------------------------------
--
-- One row per document a company has loaded (discounts, returns, credit
-- terms). content_hash is a SHA-256 of the file as loaded: `npm run embed`
-- skips a document whose text and model haven't changed, so re-running it
-- costs nothing.
CREATE TABLE public.policy_documents (
  org_id       text        NOT NULL REFERENCES public.companies (org_id),
  document_id  text        NOT NULL CHECK (document_id ~ '^[a-z][a-z0-9-]{0,40}$'),
  title        text        NOT NULL CHECK (title <> ''),
  -- Where a person finds the original, for the citation (policies/<set>/<file>).
  file         text        NOT NULL CHECK (file <> ''),
  content_hash text        NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

-- One row per rule. line is the rule's line in the file as a person sees it
-- (the title and blank lines count), so "discounts.md, line 6" points at the
-- right place. The company is on the same row as the embedding on purpose:
-- the book (19.13) shows a search that joins to the company afterwards losing
-- results to other companies' rows.
CREATE TABLE public.policy_passages (
  org_id          text         NOT NULL,
  document_id     text         NOT NULL,
  line            integer      NOT NULL CHECK (line > 0),
  content         text         NOT NULL CHECK (content <> '' AND length(content) <= 2000),
  -- vector(1024) must match the model: bge-m3 returns 1,024 numbers, and an
  -- insert with any other length fails (it is never truncated or padded).
  embedding       vector(1024) NOT NULL,
  -- Which model made the embedding. Vectors from two models can't be
  -- compared, so a search only reads rows made by the model it embeds the
  -- question with (19.16).
  embedding_model text         NOT NULL CHECK (embedding_model <> ''),
  PRIMARY KEY (org_id, document_id, line),
  -- Replacing a document deletes its old passages with it.
  FOREIGN KEY (org_id, document_id) REFERENCES public.policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- No vector index yet. At about ten passages per company an exact scan is
-- fast and never misses; step 8's last prompt adds HNSW and checks it with
-- EXPLAIN (19.14).

-- ---- 3. Product descriptions ------------------------------------------------
--
-- Nullable: a real catalog may have products nobody has described yet, and
-- find_products just doesn't find those. The embedding and its model are
-- set together or not at all.
ALTER TABLE public.products
  ADD COLUMN description           text         CHECK (description <> '' AND length(description) <= 500),
  ADD COLUMN description_embedding vector(1024),
  ADD COLUMN description_model     text,
  ADD CONSTRAINT products_description_embedding_with_model
    CHECK ((description_embedding IS NULL) = (description_model IS NULL));

-- One plain sentence per sample product. Written for the two demo companies,
-- each in its own company setting, as 0007 does, so this never relies on the
-- owner skipping row-level security. Real companies get them when the seed
-- copies a demo company (scripts/demo-data.ts) or when `npm run embed -- --org`
-- refreshes one. The words are chosen so a search by meaning has something
-- to find: "keeping papers together" should find the stapler.
SELECT set_config('app.tenant_id', 'demo-harbor-supply', true);
UPDATE public.products AS p
SET description = d.description
FROM (VALUES
  ('Copy paper A4 (box)',         'A box of five reams of white A4 paper for printers and photocopiers.'),
  ('Ballpoint pens (pack of 10)', 'Ten blue ballpoint pens for everyday writing and signing forms.'),
  ('Stapler',                     'A metal desk stapler that binds up to 25 sheets of paper together.'),
  ('Desk organizer',              'A plastic tray with compartments that keeps pens, clips and notes tidy on a desk.')
) AS d (name, description)
WHERE p.org_id = 'demo-harbor-supply' AND p.name = d.name;

SELECT set_config('app.tenant_id', 'demo-cedar-grocers', true);
UPDATE public.products AS p
SET description = d.description
FROM (VALUES
  ('Basmati rice 5kg',     'A five kilogram bag of long-grain basmati rice for everyday cooking.'),
  ('Cooking oil 1L',       'A one litre bottle of vegetable oil for frying and cooking.'),
  ('Dish soap 500ml',      'A bottle of liquid soap for washing dishes and kitchen utensils by hand.'),
  ('Green tea (100 bags)', 'A box of one hundred green tea bags for a light, hot drink.')
) AS d (name, description)
WHERE p.org_id = 'demo-cedar-grocers' AND p.name = d.name;

-- Stop if a sample product was missed (a renamed product would leave a gap).
DO $$
BEGIN
  PERFORM set_config('app.tenant_id', 'demo-harbor-supply', true);
  IF EXISTS (SELECT FROM public.products WHERE org_id = 'demo-harbor-supply' AND description IS NULL) THEN
    RAISE EXCEPTION 'A Harbor Street Supplies product has no description.';
  END IF;
  PERFORM set_config('app.tenant_id', 'demo-cedar-grocers', true);
  IF EXISTS (SELECT FROM public.products WHERE org_id = 'demo-cedar-grocers' AND description IS NULL) THEN
    RAISE EXCEPTION 'A Cedar Lane Grocers product has no description.';
  END IF;
END
$$;

-- ---- 4. Forced row-level security, exactly as step 6 -------------------------
ALTER TABLE public.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.policy_documents
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.policy_passages
  AS PERMISSIVE FOR ALL TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- ---- 5. The connector's rights ------------------------------------------------
--
-- Read only, for now: search_sales_policy and find_products read. The admin
-- tool that replaces a document (prompt 6) gets INSERT and DELETE in its own
-- migration, when it exists. Loading policies is done by the owner's
-- `npm run embed`, in a transaction with the company set.
GRANT SELECT ON public.policy_documents, public.policy_passages TO stockroom_app;

-- As in 0006: no role may TRUNCATE, because no policy would stop it.
REVOKE TRUNCATE ON public.policy_documents, public.policy_passages FROM PUBLIC, CURRENT_USER, stockroom_app;
