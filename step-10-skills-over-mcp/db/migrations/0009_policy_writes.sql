-- 0009: the rights add_policy_document needs, and no more.
--
-- The tool replaces one document for the signed-in company in one write
-- transaction: DELETE the old policy_documents row (its passages go with it
-- through ON DELETE CASCADE), then INSERT the new document and its passages.
-- So the connector gets:
--   INSERT on policy_documents and policy_passages;
--   DELETE on policy_documents only. The cascade deletes the passages as part
--          of the foreign key, so the connector never deletes a passage
--          directly, and no tool can remove single rules behind a document's back.
-- No UPDATE: a changed document is replaced whole, so its passages, lines and
-- embeddings always come from one version.
--
-- Row-level security (0008) still decides WHICH rows: USING lets a delete see
-- only the company's own document, and WITH CHECK refuses an insert for any
-- other company. The admin-only rule is the tool's (src/policies/tools.ts):
-- Postgres knows the company, not the person's role.
GRANT INSERT, DELETE ON public.policy_documents TO stockroom_app;
GRANT INSERT ON public.policy_passages TO stockroom_app;
