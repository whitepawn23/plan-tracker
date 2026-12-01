/** Summarizes root activities by status without storing derived state. */
import type { Plan } from "../../domain/contracts.js";
import { activityStatuses } from "./activity-status.js";

/** Summary properties; receives root activities only. */
export interface ActivitySummaryProps {
  /** Root activities whose status is counted. */
  activities: Plan["activities"];
}

/** Calculates and displays counts for non-empty statuses. */
export function ActivitySummary({ activities }: ActivitySummaryProps) {
  const counts: Partial<Record<Plan["activities"][number]["status"], number>> = {};
  for (const { status } of activities) counts[status] = (counts[status] ?? 0) + 1;

  return <p className="activity-summary">
    {Object.entries(activityStatuses).map(([status, { label, plural }]) => {
      const count = counts[status as keyof typeof activityStatuses];
      return count ? <span className={status} key={status}>{count} {count === 1 ? label.toLowerCase() : plural}</span> : null;
    })}
  </p>;
}
