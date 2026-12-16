// The last guard before a script changes a Neon database: is this connection
// really on the branch its target names? Called right after client.connect() in
// every script that takes --target.
//
// Neon's compute reports its project and branch IDs (neon.project_id and
// neon.branch_id). They name things and grant nothing, so environments.ts pins
// staging's and production's. A connection string pasted under the wrong name
// in .env (production's under STAGING_DATABASE_URL, say) then stops the script
// here, before any statement that changes something, and nothing is printed
// that a password could be read from.
import type pg from "pg";
import { ENVIRONMENTS, type EnvironmentName } from "../environments.ts";
import { MigrationError } from "./migrator.ts";

export type NeonIds = { projectId: string; branchId: string };

export async function neonIds(client: pg.Client): Promise<NeonIds> {
  const { rows } = await client.query<{ project: string | null; branch: string | null }>(
    "SELECT current_setting('neon.project_id', true) AS project, current_setting('neon.branch_id', true) AS branch",
  );
  const project = rows[0]?.project;
  const branch = rows[0]?.branch;
  // The CI's throwaway Postgres isn't Neon and reports neither.
  if (!project || !branch) throw new MigrationError("This database doesn't report a Neon project and branch, so it can't be checked.");
  return { projectId: project, branchId: branch };
}

export async function checkNeonBranch(client: pg.Client, target: string): Promise<void> {
  if (target !== "dev" && target !== "staging" && target !== "production") {
    throw new MigrationError(`Unknown target ${target}: use dev, staging or production.`);
  }
  const environment = ENVIRONMENTS[target as EnvironmentName];
  const ids = await neonIds(client);
  if (target === "dev") {
    // Dev must stay in the first project: never staging's or production's.
    for (const other of [ENVIRONMENTS.staging, ENVIRONMENTS.production]) {
      if (other.neon && ids.projectId === other.neon.projectId) {
        throw new MigrationError(`DEV_DATABASE_URL reaches the ${other.name} Neon project (learn-mcp-2), not step-08-dev. Nothing was changed.`);
      }
    }
    return;
  }
  if (!environment.neon) {
    throw new MigrationError(
      `The ${target} branch isn't pinned yet, so nothing was run. Run npm run neon:ids -- --target ${target} and put the two IDs it prints into environments.ts.`,
    );
  }
  if (ids.projectId !== environment.neon.projectId || ids.branchId !== environment.neon.branchId) {
    throw new MigrationError(
      `${environment.databaseUrlVariable} in .env doesn't reach the ${environment.neonBranch} branch of learn-mcp-2 (its Neon project or branch ID differs from environments.ts). Nothing was changed. Copy that branch's owner string again.`,
    );
  }
}
