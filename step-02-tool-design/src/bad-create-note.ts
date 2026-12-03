// ⚠️ A deliberately BADLY designed version of create_note, kept only to compare
// with the real one in server.ts (see TOOL-DESIGN-COMPARISON.md).
//
// Nothing imports this file, so it is type-checked but never bundled or
// deployed. Every choice below breaks a rule the good version follows.

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerBadCreateNote(server: McpServer, notes: KVNamespace): void {
  server.registerTool(
    // Vague name: save what? A file, a setting, a draft? It matches almost any
    // request that contains the word "save", and says nothing about notes.
    "save",
    {
      // No title, no description, no annotations, no output schema. The model
      // sees only the name and two bare parameter names.
      inputSchema: z.object({
        // Loose schema: any string, of any length, even empty. The model has
        // to guess what "data" means and whether a title goes in it.
        data: z.string(),
        // Free text where there are really five fixed choices, so the model
        // invents values ("Customer", "customer note", "misc") and the server
        // stores them all.
        type: z.string().optional(),
      }),
    },
    async ({ data, type }) => {
      const id = crypto.randomUUID();
      // The title is just the first 30 characters, because the schema never
      // asked for one.
      const title = data.slice(0, 30);
      await notes.put(`note:${id}`, JSON.stringify({ id, title, body: data, tag: type }));
      // A bare "ok": no ID, so the model can't read, link or delete what it made.
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}
