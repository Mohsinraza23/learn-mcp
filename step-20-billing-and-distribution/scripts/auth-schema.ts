// Used only by Better Auth's CLI to work out which tables our plugins need:
//   npx auth generate --config scripts/auth-schema.ts --output migrations/<file>.sql
// The CLI runs in Node, where there is no D1 binding, so it gets the same
// config as the Worker with an empty in-memory SQLite database instead. That
// makes the CLI write every table from scratch, as SQLite SQL that D1 runs.
// Nothing here runs in the Worker, and the secret below protects nothing.
import { DatabaseSync } from "node:sqlite";
import { createAuth } from "../src/auth/config";

export const auth = createAuth({
  database: new DatabaseSync(":memory:"),
  secret: "schema-generation-only-this-is-not-a-real-secret",
  baseURL: "http://localhost:8787",
});
