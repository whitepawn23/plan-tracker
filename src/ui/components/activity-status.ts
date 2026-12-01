/** Status labels shared by the activity summary and activity list. */
import { ActivityStatus } from "../../domain/activity-status.js";
import type { Plan } from "../../domain/contracts.js";

/** Visual metadata and labels for every domain activity status. */
export const activityStatuses = {
  [ActivityStatus.Completed]: { label: "Completed", plural: "completed", icon: "✓" },
  [ActivityStatus.InProgress]: { label: "In progress", plural: "in progress", icon: "◐" },
  [ActivityStatus.Deferred]: { label: "Deferred", plural: "deferred", icon: "◷" },
  [ActivityStatus.Pending]: { label: "Pending", plural: "pending", icon: "○" },
  [ActivityStatus.Blocked]: { label: "Blocked", plural: "blocked", icon: "!" },
  [ActivityStatus.Cancelled]: { label: "Cancelled", plural: "cancelled", icon: "×" },
} satisfies Record<Plan["activities"][number]["status"], { label: string; plural: string; icon: string }>;

/** Formats percentages using the product's English base locale. */
export const formatPercent = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 });
