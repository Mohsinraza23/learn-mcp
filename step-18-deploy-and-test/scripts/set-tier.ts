// Puts a company on a tier: writes (or removes) its row in the tenants table
// of the sign-in database, D1 (migration migrations/0002_tenants.sql). An
// operator's job, never a tool's: no tool writes to D1's tenants table.
//
//   npm run db:set-tier:dev -- --org <ID> --tier dedicated --binding TENANT_DB_ENTERPRISE
//   npm run db:set-tier:dev -- --org <ID> --tier shared
//   npm run db:set-tier:staging -- ...      the same, for the staging Worker
//   npm run db:set-tier:production -- ...   the same, for the production Worker
//
// :dev writes the local D1 that `npm run dev` uses (which talks to step-08-dev);
// :staging and :production write the remote D1 of that environment's Worker.
//
// It moves NO data. Before pointing a company with data at another database,
// copy its rows there and check them (TENANCY.md, section 2, "the move"), or
// its next call will read the new database and find nothing. For a new test
// company, seed the dedicated database instead:
//   npm run db:seed:dev -- --org <ID> --binding TENANT_DB_ENTERPRISE
import { TENANT_DATABASES } from "../src/tenant-databases.ts";
import { d1Copy, d1Execute, ORG_ID, sqlText } from "./d1.ts";
import { MigrationError } from "./migrator.ts";

const TARGETS = ["dev", "staging", "production"];

const args = process.argv.slice(2);
const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const target = option("--target");
const orgId = option("--org");
const tier = option("--tier");
const binding = option("--binding");
const known = TENANT_DATABASES.map((d) => d.binding) as string[];

function problem(): string | undefined {
  if (!target || !TARGETS.includes(target)) return `Name the target: --target ${TARGETS.join(" or --target ")}`;
  if (!orgId || !ORG_ID.test(orgId)) return "Give the company's organization ID: --org <id>.";
  if (tier === "shared") return binding === undefined ? undefined : "A shared-tier company has no --binding.";
  if (tier === "dedicated") {
    return binding !== undefined && known.includes(binding)
      ? undefined
      : `A dedicated company needs --binding, one of: ${known.join(", ")} (src/tenant-databases.ts).`;
  }
  return "--tier must be shared or dedicated.";
}

const why = problem();
if (why || !target || !orgId) {
  console.error(why);
  process.exitCode = 1;
} else {
  try {
    const copy = d1Copy(target);
    console.log(`The ${copy} D1 sign-in database (AUTH_DB).`);
    const org = sqlText(orgId, ORG_ID, "organization ID");
    const found = d1Execute<{ id: string }>(copy, `SELECT "id" FROM "organization" WHERE "id" = ${org}`);
    if (found.length === 0) {
      throw new MigrationError(`No company ${orgId} in the ${copy} D1 database. Check the ID (sign in to that Worker first).`);
    }
    if (tier === "shared") {
      // No row means the shared tier.
      d1Execute(copy, `DELETE FROM "tenants" WHERE "org_id" = ${org}`);
    } else {
      const name = sqlText(binding ?? "", /^TENANT_DB_[A-Z0-9_]{1,40}$/, "binding name");
      d1Execute(
        copy,
        `INSERT INTO "tenants" ("org_id", "tier", "database_binding") VALUES (${org}, 'dedicated', ${name})
         ON CONFLICT ("org_id") DO UPDATE SET "tier" = excluded."tier", "database_binding" = excluded."database_binding"`,
      );
    }
    console.log(tier === "shared" ? `${orgId} is on the shared tier.` : `${orgId} is on the dedicated tier, database ${binding}.`);
    console.log("No data was moved. The change applies from the company's next request.");
  } catch (error) {
    console.error(error instanceof MigrationError ? error.message : error);
    process.exitCode = 1;
  }
}
