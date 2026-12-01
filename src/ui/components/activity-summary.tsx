/** Resume las actividades principales por estado sin mantener estado derivado. */
import type { Plan } from "../../domain/contracts.js";
import { activityStatuses } from "./activity-status.js";

/** Propiedades del resumen; recibe únicamente actividades raíz. */
export interface ActivitySummaryProps {
  /** Actividades principales cuyo estado se contabiliza. */
  activities: Plan["activities"];
}

/** Calcula y presenta los recuentos localizados de los estados no vacíos. */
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
