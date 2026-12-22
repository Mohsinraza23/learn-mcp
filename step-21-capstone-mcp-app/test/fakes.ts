import type { CallRecorder } from "../src/audit";
import type { CompanyDirectory } from "../src/company";
import type { Confirm } from "../src/confirm";
import type { ApprovalRuns } from "../src/inventory/approval";
import type { UserStateApi } from "../src/user-state";

// Stand-ins for the company tools' dependencies, for tests that build the MCP
// server directly and don't call those tools. Any call fails the test loudly.
const unused = (what: string) => () => Promise.reject(new Error(`${what} is not used in this test.`));

// userState allows every write (no rate limit). Step 20's billing, search,
// imports, reports, events, settings and playbook stand-ins went with those
// features (NOTES.md, section 6).
export const unusedCompanyDeps: {
  directory: CompanyDirectory;
  userState: UserStateApi;
  call: CallRecorder;
  confirm: Confirm;
  approvals: ApprovalRuns;
} = {
  // Step 16: no audit rows, every confirmation given. The real ones are tested
  // through the Worker in the confirm and audit tests.
  call: { requestId: "req-test", orgId: "org-test", userId: "user-test", reached: false, begin: () => {}, note: () => {}, record: () => {} },
  confirm: () => Promise.resolve(null),
  userState: {
    takeToken: () => Promise.resolve({ ok: true, remaining: 20 }),
    useConfirmation: () => Promise.resolve(true),
    draftRead: unused("userState.draftRead"),
    draftChange: unused("userState.draftChange"),
    draftClear: unused("userState.draftClear"),
  },
  approvals: { start: unused("approvals.start"), notify: unused("approvals.notify") },
  directory: { myCompanies: unused("directory.myCompanies"), invite: unused("directory.invite"), remove: unused("directory.remove"), checkInvite: unused("directory.checkInvite"), checkRemoval: unused("directory.checkRemoval") },
};
