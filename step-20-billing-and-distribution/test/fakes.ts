import type { CallRecorder } from "../src/audit";
import type { CompanyDirectory } from "../src/company";
import type { BillingGate } from "../src/billing/gate";
import type { Confirm, LinkOpener } from "../src/confirm";
import { type Embedder, testEmbedder } from "../src/embeddings";
import type { PlaybookStore } from "../src/playbook";
import type { SettingsStore } from "../src/settings";
import type { ToolDeps } from "../src/tools";
import type { UserStateApi } from "../src/user-state";
import type { EventQueue } from "../src/events/messages";
import type { SubscriptionsOf } from "../src/events/subscriptions";
import type { ImportQueue } from "../src/imports/messages";
import type { ReportRuns } from "../src/reports/runs";

// Stand-ins for the company tools' dependencies, for tests that build the MCP
// server directly and don't call those tools. Any call fails the test loudly.
const unused = (what: string) => () => Promise.reject(new Error(`${what} is not used in this test.`));

// A company that never reaches a limit (step 20).
const noLimits: BillingGate = {
  admit: () => Promise.resolve(null),
  plan: () => Promise.resolve({ plan: "team", status: "active", customerId: null, subscriptionId: null, endsAt: null, lastEventAt: 0 }),
  usage: () => Promise.resolve({ tool_calls: 0, report_months: 0, import_rows: 0 }),
  quote: () => Promise.resolve({ refusal: null, warning: null }),
  take: () => Promise.resolve(null),
  giveBack: () => Promise.resolve(),
};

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
  call: CallRecorder;
  confirm: Confirm;
  searchAllowed: () => Promise<boolean>;
  openLink: LinkOpener;
  payments: ToolDeps["payments"];
} = {
  // Step 16: no audit rows, every confirmation given, no search limit. The real
  // ones are tested through the Worker in confirm, audit and rate-limit tests.
  call: { requestId: "req-test", orgId: "org-test", userId: "user-test", reached: false, billing: noLimits, begin: () => {}, note: () => {}, record: () => {} },
  confirm: () => Promise.resolve(null),
  searchAllowed: () => Promise.resolve(true),
  // Step 20: tested through the Worker in billing.test.ts.
  openLink: { ask: unused("openLink.ask"), answer: unused("openLink.answer") },
  payments: {
    plansUrl: "http://localhost:8787/plans",
    stripe: { createCheckout: unused("stripe.createCheckout"), closeCheckout: unused("stripe.closeCheckout"), createPortal: unused("stripe.createPortal") },
  },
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
    useConfirmation: () => Promise.resolve(true),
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
  directory: { myCompanies: unused("directory.myCompanies"), invite: unused("directory.invite"), remove: unused("directory.remove"), checkInvite: unused("directory.checkInvite"), checkRemoval: unused("directory.checkRemoval") },
};
