import type { MyPlanOutput } from "../../src/billing/plans";
import { CardRow, KpiCard, Panel } from "../library";

const count = (n: number) => n.toLocaleString("en-US");

// The company's plan and what it has used this month. No price list, no
// payment here: an owner or admin gets a button that opens the plans page in
// their browser.
export function Plan({ data, onOpenPlans, error }: { data: MyPlanOutput; onOpenPlans: () => void; error?: string | null }) {
  const resets = `Counts start again on ${data.resets_at.slice(0, 10)} (UTC).`;
  return (
    <Panel
      title={`${data.plan_name} plan`}
      caption={data.ends_at ? `Cancelled: it ends on ${data.ends_at.slice(0, 10)}. ${resets}` : resets}
      error={error}
      action={data.can_change_plan ? { label: "See plans in browser", onPress: onOpenPlans } : undefined}
    >
      <CardRow>
        {data.usage.map((u) => (
          <KpiCard
            key={u.meter}
            title={u.label}
            caption={u.left === 0 ? "Limit reached" : `${count(u.left)} left`}
            data={{ value: `${count(u.used)} of ${count(u.limit)}`, progress: { done: u.used, total: u.limit, label: `${u.label} used this month` } }}
          />
        ))}
      </CardRow>
    </Panel>
  );
}
