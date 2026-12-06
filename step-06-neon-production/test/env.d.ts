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
  }
}
