// Copies a demo company's sales into your own company, so your signed-in
// account sees data in Claude and ChatGPT. Or removes that copy again.
//
//   npm run db:seed:dev -- --org <your organization ID>
//   npm run db:seed:dev -- --org <ID> --from cedar --name "Cedar Lane (my copy)"
//   npm run db:seed:dev -- --org <ID> --remove
//   npm run db:seed:staging -- --org <ID>     the same, on step-18-staging
//   npm run db:seed:production -- --org <ID>  the same, on step-18-production
//
// --from harbor (the default) copies Harbor Street Supplies; --from cedar
// copies Cedar Lane Grocers. Your organization ID is the "id" column of the
// organization table in the step's D1 database (see NOTES.md).
//
// --binding TENANT_DB_ENTERPRISE seeds an enterprise company's own database
// (src/tenant-databases.ts) instead of the shared one: use it for a company
// whose tenants row puts it on the dedicated tier, because its data must live
// there. The migrations put the two demo companies in every tenant database,
// so the copy works the same way.
//
// Like the migrations, there is no default branch: you always name the one
// you mean.
import { newClient } from "../src/db.ts";
import { checkNeonBranch } from "./neon-branch.ts";
import { TENANT_DATABASES } from "../src/tenant-databases.ts";
import { copyDemoCompany, removeCompanyData, SeedError, type DemoCompany } from "./demo-data.ts";
import { describeTarget, readDatabaseUrl, withDatabase, type DatabaseUrlName } from "./env.ts";
import { MigrationError } from "./migrator.ts";

const TARGETS: Record<string, { variable: DatabaseUrlName; branch: string }> = {
  dev: { variable: "DEV_DATABASE_URL", branch: "step-08-dev" },
  staging: { variable: "STAGING_DATABASE_URL", branch: "step-18-staging" },
  production: { variable: "PRODUCTION_DATABASE_URL", branch: "step-18-production" },
};
const SOURCES: Record<string, { orgId: DemoCompany; name: string }> = {
  harbor: { orgId: "demo-harbor-supply", name: "Harbor Street Supplies (demo copy)" },
  cedar: { orgId: "demo-cedar-grocers", name: "Cedar Lane Grocers (demo copy)" },
};

const args = process.argv.slice(2);
const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

const target = TARGETS[option("--target") ?? ""];
const orgId = option("--org");
const source = SOURCES[option("--from") ?? "harbor"];
const remove = args.includes("--remove");
const bindingName = option("--binding");
const dedicated = bindingName === undefined ? undefined : TENANT_DATABASES.find((d) => d.binding === bindingName);

if (bindingName !== undefined && !dedicated) {
  console.error(`--binding must be one of: ${TENANT_DATABASES.map((d) => d.binding).join(", ")} (src/tenant-databases.ts).`);
  process.exitCode = 1;
} else if (!target) {
  console.error(`Name the branch: --target ${Object.keys(TARGETS).join(" or --target ")}`);
  process.exitCode = 1;
} else if (!orgId || orgId.startsWith("--")) {
  console.error("Give your company's organization ID: --org <id>. NOTES.md shows how to find it.");
  process.exitCode = 1;
} else if (!source) {
  console.error(`--from must be ${Object.keys(SOURCES).join(" or ")}.`);
  process.exitCode = 1;
} else {
  try {
    const shared = readDatabaseUrl(target.variable);
    const url = dedicated ? new URL(withDatabase(shared, dedicated.database)) : shared;
    console.log(`Neon branch ${target.branch}: ${describeTarget(url)}${dedicated ? ` (${dedicated.binding})` : ""}`);
    const client = newClient(url.toString(), "seeding demo data");
    await client.connect();
    try {
      // Inside the try, so a refused branch still closes the connection.
      await checkNeonBranch(client, option("--target") ?? "");
      if (remove) {
        const removed = await removeCompanyData(client, orgId);
        console.log(`Removed ${removed.sales} sale(s), ${removed.lines} line(s) and ${removed.flatRows} spreadsheet row(s) from ${orgId}.`);
      } else {
        const name = option("--name") ?? source.name;
        const copied = await copyDemoCompany(client, source.orgId, orgId, name);
        console.log(`Copied ${source.orgId} into ${orgId} ("${name}"): ${copied.sales} sale(s), ${copied.lines} line(s), ${copied.flatRows} spreadsheet row(s).`);
      }
    } finally {
      await client.end();
    }
  } catch (error) {
    // Our own errors say what to do, so only their message is shown.
    console.error(error instanceof SeedError || error instanceof MigrationError ? error.message : error);
    process.exitCode = 1;
  }
}
