// Bindings that exist only in tests (see vitest.config.ts).
declare namespace Cloudflare {
  interface Env {
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
    // The name of this run's throwaway Neon database. DATABASE_URL points at it.
    TEST_DATABASE_NAME: string;
  }
}
