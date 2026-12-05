import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Tests run inside the Workers runtime with the same wrangler.jsonc as
// `npm run dev` and `npm run deploy`, so they use the same entry point and
// compatibility date.
export default defineConfig(async () => {
  // Better Auth's tables, read here in Node and applied to the test runtime's
  // local D1 by test/apply-migrations.ts, so the auth tests can sign in.
  const migrations = await readD1Migrations("./migrations");

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        // Fixed auth settings for tests, so they never depend on a learner's
        // .dev.vars (which is git-ignored and missing in CI). Not a real secret.
        miniflare: {
          bindings: {
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-0123456789",
            BETTER_AUTH_URL: "http://localhost:8787",
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
    test: {
      setupFiles: ["./test/apply-migrations.ts"],
    },
  };
});
