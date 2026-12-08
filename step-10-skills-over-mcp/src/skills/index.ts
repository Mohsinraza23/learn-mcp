import type { McpServer } from "@modelcontextprotocol/server";
import { type Skill, type SkillReadResult, type SkillSource, SkillsExtension, skillEntry } from "@modelcontextprotocol/server/ext/skills";
import { describeError } from "../db";
import type { PlaybookStore } from "../playbook";
import type { TenantContext } from "../tenant";
import { PLAYBOOK_SKILL_NAME, renderPlaybookSkill } from "./company-playbook";
import { SKILL_FILES } from "./files.generated";

// Skills over MCP (io.modelcontextprotocol/skills), served with the MCP SDK's
// own extension, SkillsExtension. What the SDK does for us:
// - answers skills/list and skills/get, and serves each skill file through
//   resources/read under skill://<name>/<path>;
// - declares the extension (and resources) in server/discover;
// - computes each file's SHA-256 digest and size, checks every entry against
//   the spec (SKILL.md first, frontmatter name matching the folder, limits),
//   and answers an unknown skill with -32602;
// - adds ttlMs and cacheScope to every result.
//
// What we still decide, here:
// - WHICH skills each caller sees. Our SkillSource is built per request from
//   the verified tenant context: everyone gets monthly-sales-review, and a
//   company that has saved a playbook also gets company-playbook, built from
//   its own row. Nothing in a request (no URI, argument or header) can name
//   another company: the URI is the same for every company, and the content
//   is whichever company the token is for.
// - The CACHE SCOPE: private, for every result, including the file reads. The
//   list differs by company, so no shared cache may hand one company's
//   answer to another. A short ttlMs (one minute) lets a client reuse it
//   briefly; a changed playbook shows up through its new digest anyway.

const MIME = "text/markdown";
const CACHE = { ttlMs: 60_000, cacheScope: "private" } as const;

type Served = { entry: Skill; files: Map<string, string> };

// The skill's entry plus its files keyed by their full URI.
async function serve(name: string, files: Record<string, string>): Promise<Served> {
  const entry = await skillEntry(name, files);
  const byUri = new Map<string, string>();
  for (const [path, text] of Object.entries(files)) byUri.set(`skill://${name}/${path}`, text);
  return { entry, files: byUri };
}

// The shared skills are the same for everyone and fixed at build time, so
// their entries (digests included) are worked out once per Worker instance.
// This holds no request data.
let shared: Promise<Served[]> | undefined;
function sharedSkills(): Promise<Served[]> {
  shared ??= Promise.all(Object.entries(SKILL_FILES).map(([name, files]) => serve(name, files))).catch((error: unknown) => {
    shared = undefined;
    throw error;
  });
  return shared;
}

// The same URI written slightly differently (an upper-case scheme, say)
// still names the same file.
function sameUri(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return false;
  }
}

// A problem reading a playbook reaches the client as a short message, never
// a database error's text, and the log gets the kind of error only.
function safely<A extends unknown[], R>(tenant: TenantContext, method: string, work: (...args: A) => Promise<R>) {
  return async (...args: A): Promise<R> => {
    try {
      return await work(...args);
    } catch (error) {
      console.error({ event: "skills_call", requestId: tenant.requestId, orgId: tenant.orgId, userId: tenant.userId, method, outcome: "failed", error: describeError(error) });
      throw new Error("The skills could not be read because of a problem on the server. Try again in a few seconds.");
    }
  };
}

export function skillSource(tenant: TenantContext, playbooks: PlaybookStore): SkillSource {
  // The caller's company's playbook skill, or undefined if it has none.
  // Built from its row on each request (through the KV cache).
  async function playbookSkill(): Promise<Served | undefined> {
    const playbook = await playbooks.get(tenant);
    if (!playbook) return undefined;
    return serve(PLAYBOOK_SKILL_NAME, { "SKILL.md": renderPlaybookSkill(playbook) });
  }

  async function all(): Promise<Served[]> {
    const mine = await playbookSkill();
    return mine ? [...(await sharedSkills()), mine] : sharedSkills();
  }

  return {
    list: safely(tenant, "skills/list", async () => ({ skills: (await all()).map((s) => s.entry) })),
    get: safely(tenant, "skills/get", async (uri: string) => (await all()).find((s) => sameUri(s.entry.uri, uri))?.entry),
    read: safely(tenant, "resources/read", async (uri: string): Promise<SkillReadResult | undefined> => {
      for (const skill of await all()) {
        for (const [fileUri, text] of skill.files) if (sameUri(fileUri, uri)) return { text, mimeType: MIME };
      }
      return undefined;
    }),
  };
}

export function registerSkills(server: McpServer, tenant: TenantContext, playbooks: PlaybookStore): void {
  new SkillsExtension({ source: skillSource(tenant, playbooks), cacheHint: CACHE }).attach(server);
}
