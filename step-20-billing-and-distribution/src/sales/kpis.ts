import type { ReadQuery } from "../db";
import { salesTarget } from "../events/store";
import type { GetSalesKpisOutput } from "./results";

// The numbers behind get_sales_kpis: one period's key figures beside the same
// figures for the period just before it. Fixed SQL, like questions.ts: the
// company is $1 and comes from the verified token.

const DAY = 86_400_000;
const utc = (text: string) => new Date(`${text}T00:00:00Z`);
const text = (date: Date) => date.toISOString().slice(0, 10);

// The period to compare with. Whole calendar months are compared with the same
// number of months before them (July with June, the second quarter with the
// first), because months differ in length. Anything else is compared with the
// same number of days just before it.
export function periodBefore(from: string, to: string): { from: string; to: string } {
  const start = utc(from);
  const end = utc(to);
  const dayBefore = text(new Date(start.getTime() - DAY));
  const wholeMonths = from.endsWith("-01") && new Date(end.getTime() + DAY).getUTCDate() === 1;
  if (!wholeMonths) return { from: text(new Date(start.getTime() - (end.getTime() - start.getTime()) - DAY)), to: dayBefore };
  const months = (end.getUTCFullYear() - start.getUTCFullYear()) * 12 + end.getUTCMonth() - start.getUTCMonth() + 1;
  return { from: text(new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() - months, 1))), to: dayBefore };
}

// "2026-07" if the period is exactly that calendar month, or null.
export function singleMonth(from: string, to: string): string | null {
  const month = from.slice(0, 7);
  return from.endsWith("-01") && to.startsWith(month) && new Date(utc(to).getTime() + DAY).getUTCDate() === 1 ? month : null;
}

// Both periods in one query. Percentages are worked out by Postgres on numeric,
// and are null when the earlier figure is zero or missing.
const KPI_SQL = `
  WITH periods (name, first_day, last_day) AS (
    VALUES ('current', $2::date, $3::date), ('previous', $4::date, $5::date)
  ), lines AS (
    SELECT s.sale_id, s.sale_date, l.quantity, l.quantity * l.unit_price AS amount
    FROM sales AS s
    JOIN sale_lines AS l ON l.org_id = s.org_id AND l.sale_id = s.sale_id
    WHERE s.org_id = $1 AND s.sale_date BETWEEN $4::date AND $3::date
  ), totals AS (
    SELECT p.name,
           count(DISTINCT l.sale_id)::int                              AS orders,
           coalesce(sum(l.quantity), 0)::int                           AS units,
           coalesce(sum(l.amount), 0)::numeric(14,2)                   AS revenue,
           (sum(l.amount) / nullif(count(DISTINCT l.sale_id), 0))::numeric(14,2) AS average
    FROM periods AS p
    LEFT JOIN lines AS l ON l.sale_date BETWEEN p.first_day AND p.last_day
    GROUP BY p.name
  )
  SELECT c.revenue::text AS revenue,  p.revenue::text AS revenue_before, round((c.revenue - p.revenue) * 100 / nullif(p.revenue, 0), 1)::text AS revenue_change,
         c.orders,                    p.orders        AS orders_before,  round((c.orders - p.orders) * 100.0 / nullif(p.orders, 0), 1)::text   AS orders_change,
         c.units,                     p.units         AS units_before,   round((c.units - p.units) * 100.0 / nullif(p.units, 0), 1)::text      AS units_change,
         c.average::text AS average,  p.average::text AS average_before, round((c.average - p.average) * 100 / nullif(p.average, 0), 1)::text AS average_change
  FROM totals AS c, totals AS p
  WHERE c.name = 'current' AND p.name = 'previous'`;

type Value = string | number | null;

export async function salesKpis(query: ReadQuery, orgId: string, from: string, to: string, today: string): Promise<GetSalesKpisOutput> {
  const previous = periodBefore(from, to);
  const [row] = await query<Record<string, Value>>(KPI_SQL, [orgId, from, to, previous.from, previous.to]);
  if (!row) throw new Error("the KPI query returned no row");
  const kpi = (name: string, label: string, kind: "money" | "integer", key = name) => ({
    name,
    label,
    kind,
    value: row[key] ?? null,
    previous: row[`${key}_before`] ?? null,
    change_percent: (row[`${key}_change`] ?? null) as string | null,
  });

  const month = singleMonth(from, to);
  const target = month ? await salesTarget(query, orgId, month) : null;
  return {
    from,
    to,
    previous,
    unfinished: to >= today,
    kpis: [
      kpi("revenue", "Revenue", "money"),
      kpi("orders", "Orders", "integer"),
      kpi("units", "Units sold", "integer"),
      kpi("average_order_value", "Average order", "money", "average"),
    ],
    target: target && { monthly_target: target.target, sold: target.total, percent: percentOf(target.total, target.target), reached: cents(target.total) >= cents(target.target) },
  };
}

// Whole percent, rounded down, so 99.9% never reads as 100%. In whole cents,
// so no float decides whether a target is met.
const cents = (money: string): bigint => {
  const [units = "0", part = ""] = money.split(".");
  return BigInt(units + part.padEnd(2, "0").slice(0, 2));
};
const percentOf = (part: string, whole: string): number => (cents(whole) > 0n ? Number((cents(part) * 100n) / cents(whole)) : 100);
