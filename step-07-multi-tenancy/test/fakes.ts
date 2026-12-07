import type { CompanyDirectory } from "../src/company";
import type { SettingsStore } from "../src/settings";

// Stand-ins for the company tools' dependencies, for tests that build the MCP
// server directly and don't call those tools. Any call fails the test loudly.
const unused = (what: string) => () => Promise.reject(new Error(`${what} is not used in this test.`));

export const unusedCompanyDeps: { settings: SettingsStore; directory: CompanyDirectory } = {
  settings: { get: unused("settings.get"), update: unused("settings.update") },
  directory: { myCompanies: unused("directory.myCompanies"), invite: unused("directory.invite"), remove: unused("directory.remove") },
};
