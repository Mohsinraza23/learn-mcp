// Runs before each test file: creates Better Auth's tables in the test
// runtime's local D1. Already-applied migrations are skipped.
import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
