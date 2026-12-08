// Bindings that exist only in tests (see vitest.config.ts).
declare namespace Cloudflare {
  interface Env {
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
    // The name of this run's throwaway Neon database. Both strings below, and
    // the HYPERDRIVE binding, point at it.
    TEST_DATABASE_NAME: string;
    // The OWNER role on the throwaway database, for test setup and checks
    // only. The Worker never gets this: it reaches Neon through HYPERDRIVE,
    // as the stockroom_app connector role.
    TEST_OWNER_DATABASE_URL: string;
    // The OWNER role on the run's enterprise-tier database (the one the
    // TENANT_DB_ENTERPRISE binding points at in tests). For setup and checks only.
    TEST_ENTERPRISE_OWNER_DATABASE_URL: string;
    // "test": src/embeddings.ts embeds with the test embedder, not Workers AI.
    EMBEDDINGS: string;
  }
}
