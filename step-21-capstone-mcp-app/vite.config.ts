import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// How cf dev and cf build bundle the Worker: Cloudflare's Vite plugin reads
// cloudflare.config.ts. Only the Worker: the widgets are built separately by
// scripts/build-widgets.ts (configFile: false, so it never reads this file).
export default defineConfig({
	plugins: [cloudflare()],
	resolve: {
		// One copy of Zod in the bundle (was `alias` in wrangler.jsonc). The MCP SDK
		// imports "zod/v4" while Better Auth and our code import "zod". In Zod 4 both
		// are the same code, but the bundler would load them as two separate
		// modules, and schemas from one break inside the other (the Worker fails at
		// startup with "ZodLazy is not a constructor"). This points "zod/v4" at "zod".
		alias: { "zod/v4": "zod" },
	},
});
