// Fills a company you created by signing up with one of the two sample
// stockrooms, so Claude and ChatGPT have real-looking stock to show.
//
//   npm run db:seed:production -- --org <organization ID> --sample harbor
//   npm run db:seed:production -- --org <organization ID> --sample cedar
//   npm run db:seed:staging -- --org <ID> --sample harbor
//   npm run db:seed:dev -- --org <ID> --sample cedar
//   ... add --dry-run to check everything and change nothing
//
//   harbor  Harbor Street Supplies: office supplies, USD, 3 suppliers, 10 products
//   cedar   Cedar Lane Grocers: dry groceries, PKR, 3 suppliers, 10 products
//
// The organization ID is the "id" column of the organization table in that
// environment's D1 sign-in database (NOTES.md shows how to find it). On
// staging and production the script reads that table itself and refuses an ID
// that isn't there, so a typo can't create data for a company nobody owns.
// Dev's D1 is a local copy on your computer, so dev skips that check.
//
// Safe to run again: suppliers, products and settings that already exist are
// left as they are, and each stock movement has a fixed request_ref
// ("seed:<sample>:..."), so nothing is recorded twice. It only adds rows, in
// one transaction, with the company set the same way the Worker sets it, so
// row-level security checks every row. It never deletes.
import { newClient, setTenant } from "../src/db.ts";
import { ENVIRONMENTS, type EnvironmentName } from "../environments.ts";
import { d1Copy, d1Execute, ORG_ID, sqlText } from "./d1.ts";
import { describeTarget, readDatabaseUrl, withDatabase } from "./env.ts";
import { MigrationError } from "./migrator.ts";
import { checkNeonBranch } from "./neon-branch.ts";

type Supplier = { name: string; email: string; lead_time_days: number; payment_terms: string };
// on_hand is what the shelf should hold after seeding; sold is how much of it
// was received and then sold, so the history shows both kinds of movement.
type Product = { sku: string; name: string; unit: string; unit_cost: string; reorder_point: number; reorder_qty: number; supplier: string; on_hand: number; sold: number };
type Sample = { label: string; currency: string; reminderHours: number; suppliers: Supplier[]; products: Product[] };

const SAMPLES: Record<string, Sample> = {
  harbor: {
    label: "Harbor Street Supplies",
    currency: "USD",
    reminderHours: 24,
    suppliers: [
      { name: "Paper Co", email: "orders@paperco.example", lead_time_days: 3, payment_terms: "Net 30" },
      { name: "Office Hub", email: "sales@officehub.example", lead_time_days: 5, payment_terms: "Net 15" },
      { name: "InkWorks", email: "trade@inkworks.example", lead_time_days: 7, payment_terms: "Prepaid" },
    ],
    products: [
      { sku: "A4-BOX", name: "A4 copy paper, box of 5 reams", unit: "box", unit_cost: "24.50", reorder_point: 10, reorder_qty: 40, supplier: "Paper Co", on_hand: 7, sold: 33 },
      { sku: "A3-REAM", name: "A3 copy paper, ream", unit: "ream", unit_cost: "9.80", reorder_point: 5, reorder_qty: 20, supplier: "Paper Co", on_hand: 18, sold: 6 },
      { sku: "ENV-DL", name: "DL envelopes, box of 500", unit: "box", unit_cost: "14.00", reorder_point: 4, reorder_qty: 12, supplier: "Paper Co", on_hand: 0, sold: 12 },
      { sku: "PEN-BLK", name: "Ballpoint pen, black", unit: "each", unit_cost: "0.40", reorder_point: 50, reorder_qty: 200, supplier: "Office Hub", on_hand: 140, sold: 260 },
      { sku: "PEN-BLU", name: "Ballpoint pen, blue", unit: "each", unit_cost: "0.40", reorder_point: 50, reorder_qty: 200, supplier: "Office Hub", on_hand: 35, sold: 165 },
      { sku: "STAPLER", name: "Desk stapler", unit: "each", unit_cost: "7.00", reorder_point: 2, reorder_qty: 6, supplier: "Office Hub", on_hand: 1, sold: 5 },
      { sku: "STAPLES-26", name: "Staples 26/6, box of 5000", unit: "box", unit_cost: "1.90", reorder_point: 10, reorder_qty: 30, supplier: "Office Hub", on_hand: 24, sold: 16 },
      { sku: "NOTE-A5", name: "A5 notebook, ruled", unit: "each", unit_cost: "2.20", reorder_point: 20, reorder_qty: 60, supplier: "Office Hub", on_hand: 52, sold: 28 },
      { sku: "TONER-BLK", name: "Laser toner, black", unit: "each", unit_cost: "48.00", reorder_point: 3, reorder_qty: 6, supplier: "InkWorks", on_hand: 2, sold: 7 },
      { sku: "INK-CMY", name: "Inkjet cartridge, colour", unit: "each", unit_cost: "21.50", reorder_point: 4, reorder_qty: 10, supplier: "InkWorks", on_hand: 9, sold: 3 },
    ],
  },
  cedar: {
    label: "Cedar Lane Grocers",
    currency: "PKR",
    reminderHours: 12,
    suppliers: [
      { name: "Indus Mills", email: "orders@indusmills.example", lead_time_days: 2, payment_terms: "Net 7" },
      { name: "Margalla Foods", email: "sales@margallafoods.example", lead_time_days: 4, payment_terms: "Net 15" },
      { name: "Ravi Traders", email: "trade@ravitraders.example", lead_time_days: 6, payment_terms: "Cash on delivery" },
    ],
    products: [
      { sku: "ATTA-10KG", name: "Chakki atta, 10 kg", unit: "bag", unit_cost: "1450.00", reorder_point: 15, reorder_qty: 40, supplier: "Indus Mills", on_hand: 11, sold: 49 },
      { sku: "RICE-5KG", name: "Basmati rice, 5 kg", unit: "bag", unit_cost: "2100.00", reorder_point: 10, reorder_qty: 30, supplier: "Indus Mills", on_hand: 26, sold: 14 },
      { sku: "DAAL-MASOOR", name: "Masoor daal, 1 kg", unit: "pack", unit_cost: "380.00", reorder_point: 20, reorder_qty: 50, supplier: "Indus Mills", on_hand: 44, sold: 26 },
      { sku: "SUGAR-1KG", name: "Sugar, 1 kg", unit: "pack", unit_cost: "155.00", reorder_point: 30, reorder_qty: 100, supplier: "Margalla Foods", on_hand: 0, sold: 100 },
      { sku: "OIL-5L", name: "Cooking oil, 5 litre", unit: "tin", unit_cost: "2650.00", reorder_point: 8, reorder_qty: 20, supplier: "Margalla Foods", on_hand: 13, sold: 17 },
      { sku: "TEA-950G", name: "Black tea, 950 g", unit: "pack", unit_cost: "1180.00", reorder_point: 10, reorder_qty: 24, supplier: "Margalla Foods", on_hand: 6, sold: 18 },
      { sku: "SALT-800G", name: "Iodised salt, 800 g", unit: "pack", unit_cost: "60.00", reorder_point: 25, reorder_qty: 60, supplier: "Margalla Foods", on_hand: 47, sold: 13 },
      { sku: "MILK-PWD", name: "Milk powder, 900 g", unit: "tin", unit_cost: "1620.00", reorder_point: 6, reorder_qty: 18, supplier: "Ravi Traders", on_hand: 9, sold: 9 },
      { sku: "SOAP-BAR", name: "Bath soap, bar", unit: "each", unit_cost: "95.00", reorder_point: 40, reorder_qty: 120, supplier: "Ravi Traders", on_hand: 31, sold: 89 },
      { sku: "DETERGENT-1KG", name: "Washing powder, 1 kg", unit: "pack", unit_cost: "420.00", reorder_point: 12, reorder_qty: 36, supplier: "Ravi Traders", on_hand: 20, sold: 16 },
    ],
  },
};

// Who the history says did it: not a person, so the audit trail and the
// movements say plainly that a script loaded them (AGENTS.md: service identity).
const SEEDER = "service:sample-seed";

const args = process.argv.slice(2);
const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const target = option("--target");
const orgId = option("--org");
const sampleName = option("--sample");
const sample = SAMPLES[sampleName ?? ""];
const dryRun = args.includes("--dry-run");

class SeedError extends Error {}

// Staging and production: the company must exist in that environment's D1.
function checkCompany(env: string, id: string): string {
  if (env === "dev") return "(dev: D1 not checked)";
  const quoted = sqlText(id, ORG_ID, "organization ID");
  const found = d1Execute<{ name: string }>(d1Copy(env), `SELECT "name" FROM "organization" WHERE "id" = ${quoted}`);
  if (found.length === 0) {
    throw new SeedError(`No company with the ID ${id} in the ${env} D1 sign-in database. Sign up on ${ENVIRONMENTS[env as EnvironmentName].origin} and create the company first, then copy its ID (NOTES.md). Nothing was changed.`);
  }
  return `"${found[0]?.name}"`;
}

if (target !== "dev" && target !== "staging" && target !== "production") {
  console.error("Name the environment: --target dev, --target staging or --target production");
  process.exitCode = 1;
} else if (!orgId || !ORG_ID.test(orgId)) {
  console.error("Give the company's organization ID: --org <id> (letters, digits, _ and - only). NOTES.md shows how to find it.");
  process.exitCode = 1;
} else if (!sample) {
  console.error(`Choose a sample: --sample ${Object.keys(SAMPLES).join(" or --sample ")}`);
  process.exitCode = 1;
} else {
  try {
    const company = checkCompany(target, orgId);
    // The owner string names the branch's default database; the inventory
    // tables live in the environment's own one (environments.ts, neonDatabase).
    const env = ENVIRONMENTS[target];
    const url = new URL(withDatabase(readDatabaseUrl(env.databaseUrlVariable), env.neonDatabase));
    console.log(`${env.neonBranch}: ${describeTarget(url)}. Company ${orgId} ${company}, sample ${sample.label}.`);
    const client = newClient(url.toString(), "seeding a sample company");
    await client.connect();
    try {
      await checkNeonBranch(client, target);
      await client.query("BEGIN");
      try {
        // Row-level security is forced on every table: set the company first,
        // as the Worker does, so a row for any other company is refused.
        await setTenant(client, orgId);
        const counts = { suppliers: 0, products: 0, movements: 0 };

        const settings = await client.query(
          `INSERT INTO company_settings (org_id, currency, approval_reminder_hours) VALUES ($1, $2, $3) ON CONFLICT (org_id) DO NOTHING`,
          [orgId, sample.currency, sample.reminderHours],
        );

        for (const s of sample.suppliers) {
          const added = await client.query(
            `INSERT INTO suppliers (org_id, name, email, lead_time_days, payment_terms) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
            [orgId, s.name, s.email, s.lead_time_days, s.payment_terms],
          );
          counts.suppliers += added.rowCount ?? 0;
        }

        for (const p of sample.products) {
          const added = await client.query(
            `INSERT INTO products (org_id, sku, name, unit, unit_cost, reorder_point, reorder_qty, preferred_supplier_id)
             SELECT $1, $2, $3, $4, $5, $6, $7, supplier_id FROM suppliers WHERE org_id = $1 AND lower(name) = lower($8)
             ON CONFLICT DO NOTHING`,
            [orgId, p.sku, p.name, p.unit, p.unit_cost, p.reorder_point, p.reorder_qty, p.supplier],
          );
          counts.products += added.rowCount ?? 0;
          // Received, then sold, so the shelf ends at on_hand. Fixed references
          // make a second run record nothing.
          const moves: [string, number, string][] = [
            ["receive", p.on_hand + p.sold, "Opening stock (sample data)"],
            ["sale", -p.sold, "Sales to date (sample data)"],
          ];
          for (const [kind, change, reason] of moves) {
            if (change === 0) continue;
            const moved = await client.query(
              `INSERT INTO stock_movements (org_id, product_id, quantity_change, kind, reason, created_by, request_ref)
               SELECT $1, product_id, $3, $4, $5, $6, $7 FROM products WHERE org_id = $1 AND sku = $2
               ON CONFLICT DO NOTHING`,
              [orgId, p.sku, change, kind, reason, SEEDER, `seed:${sampleName}:${p.sku}:${kind}`],
            );
            counts.movements += moved.rowCount ?? 0;
          }
        }

        const low = await client.query<{ n: string }>("SELECT count(*) AS n FROM stock_levels WHERE org_id = $1 AND on_hand <= reorder_point", [orgId]);
        if (dryRun) {
          await client.query("ROLLBACK");
          console.log(`Dry run: would add ${counts.suppliers} supplier(s), ${counts.products} product(s), ${counts.movements} stock movement(s)${settings.rowCount ? " and the settings row" : ""}; ${low.rows[0]?.n} product(s) would be low. Nothing was changed.`);
        } else {
          await client.query("COMMIT");
          console.log(`Added ${counts.suppliers} supplier(s), ${counts.products} product(s), ${counts.movements} stock movement(s)${settings.rowCount ? " and the settings row" : ""}. ${low.rows[0]?.n} product(s) are now at or below their reorder point.`);
        }
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    } finally {
      await client.end();
    }
  } catch (error) {
    // Our own errors say what to do. A Postgres error shows its message and
    // code only, never the connection details.
    if (error instanceof SeedError || error instanceof MigrationError) console.error(error.message);
    else if (error instanceof Error) console.error(`Nothing was changed: ${error.message}${"code" in error ? ` (${String(error.code)})` : ""}`);
    else console.error(error);
    process.exitCode = 1;
  }
}
