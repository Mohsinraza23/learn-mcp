import type { CompanyDirectory } from "../src/company";
import { type Embedder, testEmbedder } from "../src/embeddings";
import type { PlaybookStore } from "../src/playbook";
import type { SettingsStore } from "../src/settings";

// Stand-ins for the company tools' dependencies, for tests that build the MCP
// server directly and don't call those tools. Any call fails the test loudly.
const unused = (what: string) => () => Promise.reject(new Error(`${what} is not used in this test.`));

// The test embedder too, so the search tools never reach Workers AI.
export const unusedCompanyDeps: { settings: SettingsStore; playbooks: PlaybookStore; directory: CompanyDirectory; embedder: Embedder } = {
  embedder: testEmbedder(),
  settings: { get: unused("settings.get"), update: unused("settings.update") },
  playbooks: { get: unused("playbooks.get"), save: unused("playbooks.save") },
  directory: { myCompanies: unused("directory.myCompanies"), invite: unused("directory.invite"), remove: unused("directory.remove") },
};
