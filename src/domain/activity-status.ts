/** Activity status catalog shared by the domain, transport, and panel. */
export const ActivityStatus = {
  /** Activity has not started. */
  Pending: "pending",
  /** Activity is currently in progress. */
  InProgress: "in_progress",
  /** Activity is completed. */
  Completed: "completed",
  /** Activity is blocked by an obstacle. */
  Blocked: "blocked",
  /** Activity was explicitly deferred. */
  Deferred: "deferred",
  /** Activity was cancelled. */
  Cancelled: "cancelled",
} as const;

/** Union of values accepted by the status catalog. */
export type ActivityStatusValue = typeof ActivityStatus[keyof typeof ActivityStatus];

/** Whether a status represents the end of an activity active lifecycle. */
export function isTerminalStatus(status: ActivityStatusValue): boolean {
  return status === ActivityStatus.Completed || status === ActivityStatus.Cancelled;
}
