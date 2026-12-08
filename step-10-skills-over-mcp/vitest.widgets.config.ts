import { defineConfig } from "vitest/config";

// The widget tests (widgets/test/) render the React views in Node, with no
// Workers runtime and no database, so they run on any network. `npm test`
// runs these first, then the Worker tests in vitest.config.ts.
export default defineConfig({
  oxc: { jsx: { runtime: "automatic", importSource: "react" } },
  resolve: { alias: { "zod/v4": "zod" } },
  test: {
    environment: "node",
    include: ["widgets/test/**/*.test.{ts,tsx}"],
  },
});
