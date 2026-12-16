// Marks a user's email address as verified in the sign-in database (D1), so
// they can accept an invitation (TENANCY.md, section 4, "Invitations").
//
//   npm run auth:verify-email:dev -- --email person@example.com
//   npm run auth:verify-email:staging -- --email person@example.com (or :production)
//
// This server sends no email, so it can't verify an address itself. Run this
// only after confirming, outside Stockroom, that the person really holds that
// inbox (for example, they replied from it). It is an operator's job: no tool
// and no page can do it.
import { d1Copy, d1Execute, sqlText } from "./d1.ts";
import { MigrationError } from "./migrator.ts";

const TARGETS = ["dev", "staging", "production"];
const EMAIL = /^[a-z0-9._%+-]{1,64}@[a-z0-9.-]{1,185}\.[a-z]{2,63}$/;

const args = process.argv.slice(2);
const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const target = option("--target");
const email = option("--email")?.trim().toLowerCase();

if (!target || !TARGETS.includes(target)) {
  console.error(`Name the target: --target ${TARGETS.join(" or --target ")}`);
  process.exitCode = 1;
} else if (!email || !EMAIL.test(email)) {
  console.error("Give the user's email address: --email person@example.com");
  process.exitCode = 1;
} else {
  try {
    const copy = d1Copy(target);
    const quoted = sqlText(email, EMAIL, "email address");
    const found = d1Execute<{ id: string }>(copy, `SELECT "id" FROM "user" WHERE "email" = ${quoted}`);
    if (found.length === 0) throw new MigrationError(`No user with the email ${email} in the ${copy} D1 database. They must create an account first.`);
    d1Execute(copy, `UPDATE "user" SET "emailVerified" = 1, "updatedAt" = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE "email" = ${quoted}`);
    console.log(`${email} is now verified in the ${copy} D1 database. They can accept invitations sent to it.`);
  } catch (error) {
    console.error(error instanceof MigrationError ? error.message : error);
    process.exitCode = 1;
  }
}
