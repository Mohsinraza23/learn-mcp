import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call, type Company, DIRECTIONS, expectNothingOf, setUpCompanies, tearDownCompanies } from "./companies";
import { mcpRequest } from "../helpers";

// Skills across the company line (step 10). Company A (shared tier) has a copy
// of Harbor's playbook and company B (dedicated tier) a copy of Cedar's, each
// copied with the demo data (scripts/demo-data.ts). Both see the same
// company-playbook URI, and each must get only its own company's content
// through skills/list, skills/get and resources/read, in both directions.
// Every check has a positive control, so a call that sees nothing can't pass.

const companies: Partial<Record<"a" | "b", Company>> = {};
const get = (key: "a" | "b"): Company => {
  const company = companies[key];
  if (!company) throw new Error("setUpCompanies did not run");
  return company;
};

// Text that only each company's playbook contains (migration 0011's demo rows).
const PLAYBOOK_MARKERS: Record<"a" | "b", string[]> = {
  a: ["Copy paper is sold by the ream only", "PKR 1,500", "sales lead"],
  b: ["Fresh produce is never returned", "PKR 800", "store manager"],
};

beforeAll(async () => {
  Object.assign(companies, await setUpCompanies());
}, 180_000);

afterAll(async () => {
  await tearDownCompanies(companies.a, companies.b);
}, 120_000);

const PLAYBOOK = "skill://company-playbook/SKILL.md";
type Entry = { uri: string; resources: { uri: string; digest: string }[] };

async function rpc(token: string, method: string, params: Record<string, unknown> = {}) {
  const response = await mcpRequest(token, method, params);
  return (await response.json()) as { result?: Record<string, unknown>; error?: { code: number } };
}

describe.each(DIRECTIONS)("%s", (_name, selfKey, otherKey) => {
  const self = () => get(selfKey);
  const other = () => get(otherKey);
  const token = () => self().user.accessToken;

  // Nothing of the other company: neither its data markers nor its playbook's.
  function expectNoneOfTheirs(seen: unknown, where: string) {
    expectNothingOf(other(), seen, where);
    const text = JSON.stringify(seen);
    for (const marker of PLAYBOOK_MARKERS[otherKey]) expect(text, `${where} showed ${other().label}'s playbook ("${marker}")`).not.toContain(marker);
  }

  it("skills/list lists its own playbook, and nothing of the other company's", async () => {
    const listed = await rpc(token(), "skills/list");
    const skills = (listed.result?.skills ?? []) as Entry[];
    expect(skills.map((s) => s.uri)).toContain(PLAYBOOK);
    expect(listed.result?.cacheScope).toBe("private");
    expectNoneOfTheirs(listed, "skills/list");
  });

  it("skills/get and resources/read give its own playbook only, with its own digest", async () => {
    const mine = await rpc(token(), "skills/get", { uri: PLAYBOOK });
    const theirs = await rpc(other().user.accessToken, "skills/get", { uri: PLAYBOOK });
    const myDigest = (mine.result?.skill as Entry | undefined)?.resources[0]?.digest;
    expect(myDigest).toMatch(/^sha256:/);
    // Same URI, different company, different content.
    expect(myDigest).not.toBe((theirs.result?.skill as Entry | undefined)?.resources[0]?.digest);
    expect(mine.result?.cacheScope).toBe("private");
    expectNoneOfTheirs(mine, "skills/get");

    const read = await rpc(token(), "resources/read", { uri: PLAYBOOK });
    const text = JSON.stringify(read);
    // Positive control: its own playbook's text is there.
    for (const marker of PLAYBOOK_MARKERS[selfKey]) expect(text, marker).toContain(marker);
    expectNoneOfTheirs(read, "resources/read");
  });

  it("no URI reaches the other company's playbook", async () => {
    for (const uri of [
      `skill://company-playbook/${other().orgId}/SKILL.md`,
      `skill://${other().orgId}/company-playbook/SKILL.md`,
      `skill://company-playbook/SKILL.md?org=${other().orgId}`,
      `skill://company-playbook/SKILL.md#${other().orgId}`,
    ]) {
      for (const method of ["skills/get", "resources/read"]) {
        const attempt = await rpc(token(), method, { uri });
        expect(attempt.result, `${method} ${uri}`).toBeUndefined();
        expect(attempt.error, `${method} ${uri}`).toBeDefined();
        // The error may repeat the URI the test sent, which names the other
        // company's ID; that echo isn't a leak, anything else would be.
        const seen = JSON.stringify(attempt).replaceAll(other().orgId, "<sent by the test>");
        expectNoneOfTheirs(seen, `${method} ${uri}`);
      }
    }
  });

  it("saving its own playbook leaves the other company's skill unchanged", async () => {
    const theirsBefore = await rpc(other().user.accessToken, "skills/get", { uri: PLAYBOOK });
    const saved = await call(token(), "update_company_playbook", { product_terms: [`Cross-tenant term ${selfKey}`] });
    expect(saved.isError, saved.content[0]?.text).toBeFalsy();
    // Positive control: its own skill shows the new term.
    expect(JSON.stringify(await rpc(token(), "resources/read", { uri: PLAYBOOK }))).toContain(`Cross-tenant term ${selfKey}`);
    const theirsAfter = await rpc(other().user.accessToken, "skills/get", { uri: PLAYBOOK });
    expect(theirsAfter).toEqual(theirsBefore);
    expect(JSON.stringify(await rpc(other().user.accessToken, "resources/read", { uri: PLAYBOOK }))).not.toContain(`Cross-tenant term ${selfKey}`);
  });
});
