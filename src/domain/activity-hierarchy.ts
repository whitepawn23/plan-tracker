/** Derives hierarchy and progress without modifying the supplied activities. */
import { ActivityStatus, isTerminalStatus } from "./activity-status.js";
import { activityProgress, type Plan } from "./contracts.js";

/** Activity type inferred from the shared schema. */
type Activity = Plan["activities"][number];

/**
 * Calculates a parent aggregate status from its children.
 * Precedence: all cancelled, all completed, in progress, pending,
 * then blocked or deferred with derived counts.
 * @param children Direct children of the same parent.
 * @returns Status and progress that replace the parents derived fields.
 */
export function deriveParent(children: readonly Activity[]): Pick<Activity, "status" | "subactivityProgress" | "derivedReason"> {
  const subactivityProgress = activityProgress(children);
  const unfinished = children.filter(({ status }) => !isTerminalStatus(status));
  if (subactivityProgress.total === 0) return { status: ActivityStatus.Cancelled, subactivityProgress };
  if (unfinished.length === 0) return { status: ActivityStatus.Completed, subactivityProgress };
  if (unfinished.some(({ status }) => status === ActivityStatus.InProgress)) return { status: ActivityStatus.InProgress, subactivityProgress };
  if (unfinished.some(({ status }) => status === ActivityStatus.Pending)) return { status: ActivityStatus.Pending, subactivityProgress };
  const blocked = unfinished.filter(({ status }) => status === ActivityStatus.Blocked).length;
  return {
    status: blocked ? ActivityStatus.Blocked : ActivityStatus.Deferred,
    subactivityProgress,
    derivedReason: { blocked, deferred: unfinished.length - blocked },
  };
}

/**
 * Sorts roots and children by position, and calculates statuses, active activity, and progress.
 * Does not sort or modify the input array or objects. Derived roots are
 * new projections; other entries share references, and the output is read-only.
 * @param activities Flat activities with valid relationships and positions.
 * @returns Hierarchical view ready for snapshots and aggregate counts.
 */
export function summarizeActivities(activities: readonly Activity[]) {
  const groups = new Map<string, Activity[]>();
  for (const activity of activities) {
    if (!activity.parentActivityId) continue;
    const siblings = groups.get(activity.parentActivityId);
    if (siblings) siblings.push(activity);
    else groups.set(activity.parentActivityId, [activity]);
  }
  /** Compares positions without changing source order. */
  function byPosition(a: Activity, b: Activity) {
    return a.position - b.position;
  }
  const roots = activities.filter(({ parentActivityId }) => !parentActivityId).sort(byPosition);
  const summarizedRoots: Activity[] = [];
  const ordered = roots.flatMap((root) => {
    const children = groups.get(root.activityId);
    if (!children) {
      summarizedRoots.push(root);
      return [root];
    }
    const { derivedReason, ...derived } = deriveParent(children);
    const summarizedRoot = { ...root, ...derived };
    if (derivedReason) summarizedRoot.derivedReason = derivedReason;
    else delete summarizedRoot.derivedReason;
    summarizedRoots.push(summarizedRoot);
    return [summarizedRoot, ...children.toSorted(byPosition)];
  });
  const active = ordered.filter(({ activityId, status }) => status === ActivityStatus.InProgress && !groups.has(activityId));
  const progress = activityProgress(summarizedRoots);
  return { activities: ordered, active, progress };
}
