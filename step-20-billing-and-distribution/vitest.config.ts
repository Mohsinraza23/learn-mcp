import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { readDatabaseUrl } from "./scripts/env.ts";
import { enterpriseTestDatabaseName, testDatabaseName, withDatabase } from "./test/test-database.ts";

// Tests run inside the Workers runtime with the same cloudflare.config.ts as
// `npm run dev` and `npm run deploy`, so they use the same entry point and
// compatibility date.
export default defineConfig(async () => {
  // Better Auth's tables, read here in Node and applied to the test runtime's
  // local D1 by test/apply-migrations.ts, so the auth tests can sign in.
  const migrations = await readD1Migrations("./migrations");

  // Neon: every test run gets its own empty database on the dev branch, so
  // tests run real SQL against real Postgres and never touch the step-15 (production)
  // branch. test/global-setup.ts creates it and applies db/migrations before
  // the tests start, and drops it when they finish. This throws, and the run
  // stops with a message saying what to fill in, if .env has no
  // DEV_DATABASE_URL yet.
  const devUrl = readDatabaseUrl("DEV_DATABASE_URL");
  // The stockroom_app connector role on the same branch. The Worker under test
  // gets it through its HYPERDRIVE binding, pointed at this run's database,
  // so every tool test runs with exactly the rights the deployed Worker has.
  const connectorUrl = readDatabaseUrl("CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE");
  // Picked once per run. Vitest may load this file more than once in the same
  // process, and global-setup.ts must create the same name the Worker gets.
  process.env.LEARN_MCP_TEST_DATABASE ??= testDatabaseName();
  const testDatabase = process.env.LEARN_MCP_TEST_DATABASE;
  // The enterprise tier's own database in tests: a second throwaway database
  // on the same branch, made and migrated by global-setup.ts as well.
  const enterpriseDatabase = enterpriseTestDatabaseName(testDatabase);
  // The Workers test pool refuses to start when a Hyperdrive binding in
  // cloudflare.config.ts has no local connection string, even though `hyperdrives`
  // below replaces it. HYPERDRIVE's comes from .env; this one is set here, to
  // the same test database the override uses, so tests never need a
  // TENANT_DB_ENTERPRISE line in .env (npm run dev still does).
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_TENANT_DB_ENTERPRISE = withDatabase(connectorUrl, enterpriseDatabase);

  return {
    plugins: [
      cloudflareTest({
        // Read cloudflare.config.ts (evaluated in mode "test").
        config: true,
        // No remote bindings in tests: the AI binding would otherwise need a
        // Cloudflare login and the network, and would spend the daily
        // allowance. Tests embed with the test embedder (EMBEDDINGS below).
        remoteBindings: false,
        // Fixed settings for tests, so they never depend on a learner's
        // .dev.vars (which is git-ignored and missing in CI). Not a real secret.
        miniflare: {
          bindings: {
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            // Seals confirmations (src/confirm.ts). Also not a real secret.
            CONFIRMATION_KEY: "test-only-confirmation-key-0123456789-abcdefghij",
            // Stripe (step 20): fake values. No test ever calls Stripe.
            STRIPE_SECRET_KEY: "sk_test_vitest",
            STRIPE_WEBHOOK_SECRET: "whsec_vitest",
            LISTING: "direct",
            BETTER_AUTH_URL: "http://localhost:8787",
            TEST_MIGRATIONS: migrations,
            // The owner role, for test setup and checks only (test/env.d.ts).
            TEST_OWNER_DATABASE_URL: withDatabase(devUrl, testDatabase),
            TEST_ENTERPRISE_OWNER_DATABASE_URL: withDatabase(devUrl, enterpriseDatabase),
            TEST_DATABASE_NAME: testDatabase,
            // src/embeddings.ts embedderFor(): the deterministic test embedder.
            EMBEDDINGS: "test",
          },
          // Replaces the bindings in cloudflare.config.ts: in tests, each Hyperdrive
          // is a direct connection to one of the run's databases as the
          // connector role (one role for the whole branch, so one password).
          hyperdrives: {
            HYPERDRIVE: withDatabase(connectorUrl, testDatabase),
            TENANT_DB_ENTERPRISE: withDatabase(connectorUrl, enterpriseDatabase),
          },
        },
      }),
    ],
    test: {
      // Database tests open real connections to Neon, and one connection can
      // take a few seconds on a slow link. db.ts fails a connection after 10 s
      // and a query after 15 s, so a cut connection still fails the test
      // with its own clear error, well before this limit.
      testTimeout: 30_000,
      // Run test files one at a time rather than side by side, so only one
      // file's connections to Neon are open at once. Gentler on a slow or
      // unreliable network; the run takes a little longer.
      fileParallelism: false,
      // Only the Worker tests. The widget tests run in Node, under
      // vitest.widgets.config.ts.
      include: ["test/**/*.test.ts"],
      globalSetup: ["./test/global-setup.ts"],
      setupFiles: ["./test/apply-migrations.ts"],
    },
  };
});
