import type { CompanyDirectory } from "../src/company";
import { type Embedder, testEmbedder } from "../src/embeddings";
import type { PlaybookStore } from "../src/playbook";
import type { SettingsStore } from "../src/settings";
import type { UserStateApi } from "../src/user-state";
import type { EventQueue } from "../src/events/messages";
import type { SubscriptionsOf } from "../src/events/subscriptions";
import type { ImportQueue } from "../src/imports/messages";
import type { ReportRuns } from "../src/reports/runs";

// Stand-ins for the company tools' dependencies, for tests that build the MCP
// server directly and don't call those tools. Any call fails the test loudly.
const unused = (what: string) => () => Promise.reject(new Error(`${what} is not used in this test.`));

// The test embedder too, so the search tools never reach Workers AI.
// userState allows every write (no rate limit) and has no draft: these tests
// don't exercise step 11, which test/user-state.test.ts and test/drafts.test.ts do.
export const unusedCompanyDeps: {
  settings: SettingsStore;
  playbooks: PlaybookStore;
  directory: CompanyDirectory;
  embedder: Embedder;
  userState: UserStateApi;
  importQueue: ImportQueue;
  reportRuns: ReportRuns;
  events: { queue: EventQueue; subscriptionsOf: SubscriptionsOf; ownHost: string };
} = {
  events: {
    queue: { sendBatch: unused("events.queue.sendBatch") },
    subscriptionsOf: () => {
      throw new Error("events.subscriptionsOf is not used in this test.");
    },
    ownHost: "localhost",
  },
  reportRuns: { start: unused("reportRuns.start"), approve: unused("reportRuns.approve"), confirm: unused("reportRuns.confirm"), terminate: unused("reportRuns.terminate"), status: unused("reportRuns.status") },
  importQueue: { sendBatch: unused("importQueue.sendBatch") },
  userState: {
    takeToken: () => Promise.resolve({ ok: true, remaining: 20 }),
    viewDraft: () => Promise.resolve(null),
    updateDraft: unused("userState.updateDraft"),
    clearDraft: unused("userState.clearDraft"),
    beginSubmit: unused("userState.beginSubmit"),
    finishSubmit: unused("userState.finishSubmit"),
    abortSubmit: unused("userState.abortSubmit"),
  },
  embedder: testEmbedder(),
  settings: { get: unused("settings.get"), update: unused("settings.update") },
  playbooks: { get: unused("playbooks.get"), save: unused("playbooks.save") },
  directory: { myCompanies: unused("directory.myCompanies"), invite: unused("directory.invite"), remove: unused("directory.remove") },
};
