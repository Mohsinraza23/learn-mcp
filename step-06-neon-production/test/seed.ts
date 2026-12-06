import { env } from "cloudflare:workers";
import { copyDemoCompany, removeCompanyData, type DemoCompany } from "../scripts/demo-data";
import { newClient } from "../src/db";

// Gives a test company a copy of a demo company's data, through the same code
// as the seed script (scripts/demo-data.ts), so the tests check that too.
// Each test user signs up through the Worker and gets a brand-new company with
// a random Better Auth organization ID and no sales.

export function copyCompanyData(from: DemoCompany, to: string): Promise<unknown> {
  return withClient("copying demo data for a test", (client) => copyDemoCompany(client, from, to, `${from} (test copy)`));
}

export function deleteCompanyData(orgId: string): Promise<unknown> {
  return withClient("deleting a test company's data", (client) => removeCompanyData(client, orgId));
}

async function withClient<T>(purpose: string, work: (client: ReturnType<typeof newClient>) => Promise<T>): Promise<T> {
  const client = newClient(env.TEST_OWNER_DATABASE_URL, purpose);
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}
