/** Applies ordered batches of activity changes to locally owned structures. */
import { randomUUID } from "node:crypto";
import { ActivityStatus, isTerminalStatus } from "./activity-status.js";
import { ActivityChangeType } from "./activity-change-type.js";
import { MAX_SUBACTIVITIES_PER_PARENT } from "./functional-limits.js";
import { PlanErrorCode } from "./plan-error.js";
import { summarizeActivities } from "./activity-hierarchy.js";
import { PlanError } from "./plan-error.js";
import type { Plan, UpdateInput } from "./contracts.js";

/** Activity action inferred directly from the update schema. */
export type ActivityChange = UpdateInput["changes"][number];

/** Ordered application result with hierarchy and progress already derived. */
export type ActivityUpdate = ReturnType<typeof summarizeActivities>;

/**
 * Applies changes in order to a copy of the activities and validates final invariants.
 * Explicit reopening is allowed only for terminal activities. Editing completed executable
 * work returns it to pending; adding children makes a root's state derived. Deferred
 * activities can resume only as deferred, pending, or in progress. Blocked and deferred
 * statuses require their corresponding reason. Parents derive status and progress from
 * their children, and at most one leaf can be in progress. PlanStore provides persistence atomicity.
 * Does not modify the `previousActivities` array or its objects. It creates a new array and shallow
 * copies of its activities; nested object values retain shared references to the input.
 * The batch mutates only top-level properties on the copies, never nested values. The result
 * owns new top-level activities, although nested values may remain shared; a consumer that mutates
 * them would also mutate the input values. `randomUUID()` assigns new IDs, so additions are not
 * strictly deterministic.
 * @param previousActivities Activities from the current snapshot.
 * @param changes Syntactically validated actions in requested order.
 * @returns Ordered activities, executable leaves, and progress derived from the batch.
 * @throws {PlanError} If an action references invalid data or violates a domain rule.
 */
export function applyActivityChanges(
  previousActivities: Plan["activities"],
  changes: ActivityChange[],
): ActivityUpdate {
  // This copy is the only structure that batch actions may mutate.
  const activities = previousActivities.map((activity) => ({ ...activity }));
  const byId = new Map(activities.map((activity) => [activity.activityId, activity]));

  /** @param id UUID that must identify an existing root in the batch. */
  function root(id: string) {
    const parent = byId.get(id);
    if (!parent || parent.parentActivityId) {
      throw new PlanError(PlanErrorCode.InvalidParent, "The parent must be a root activity in this plan.");
    }
    return parent;
  }

  for (const change of changes) {
    if (change.type === ActivityChangeType.AddActivity) {
      const { title, description, parentActivityId } = change;
      const siblings = activities.filter((activity) => activity.parentActivityId === parentActivityId);
      if (parentActivityId) {
        const parent = root(parentActivityId);
        if (siblings.length >= MAX_SUBACTIVITIES_PER_PARENT) throw new PlanError(PlanErrorCode.TooManySubactivities, `A root can contain up to ${MAX_SUBACTIVITIES_PER_PARENT} subactivities.`);
        // A derived parent cannot retain reasons from its earlier executable state.
        delete parent.blockedReason;
        delete parent.deferredReason;
      }
      const activity = {
        activityId: randomUUID(), title, description, ...(parentActivityId && { parentActivityId }),
        status: ActivityStatus.Pending, position: siblings.length + 1,
      };
      activities.push(activity);
      byId.set(activity.activityId, activity);
      continue;
    }

    if (change.type === ActivityChangeType.ReorderActivities) {
      if (change.parentActivityId) root(change.parentActivityId);
      const siblings = new Map(activities.filter((activity) => activity.parentActivityId === change.parentActivityId)
        .map((activity) => [activity.activityId, activity]));
      if (change.activityIds.length !== siblings.size) {
        throw new PlanError(PlanErrorCode.InvalidActivityOrder, "Order must include every activity in the group exactly once.");
      }
      change.activityIds.forEach((id, index) => {
        const activity = siblings.get(id);
        if (!activity) {
          throw new PlanError(PlanErrorCode.InvalidActivityOrder, "Order must include every activity in the group exactly once.");
        }
        siblings.delete(id);
        activity.position = index + 1;
      });
      continue;
    }

    const activity = byId.get(change.activityId);
    if (!activity) throw new PlanError(PlanErrorCode.ActivityNotFound, "Activity is not in this plan.");
    const hasChildren = activities.some(({ parentActivityId }) => parentActivityId === activity.activityId);
    if (change.type === ActivityChangeType.RenameActivity || change.type === ActivityChangeType.SetActivityDescription) {
      const changed = change.type === ActivityChangeType.RenameActivity
        ? activity.title !== change.title
        : activity.description !== (change.description ?? undefined);
      if (!changed) continue;
      if (change.type === ActivityChangeType.RenameActivity) activity.title = change.title;
      else if (change.description === null) delete activity.description;
      else activity.description = change.description;
      if (!hasChildren && activity.status === ActivityStatus.Completed) activity.status = ActivityStatus.Pending;
      continue;
    }
    if (hasChildren) {
      throw new PlanError(PlanErrorCode.DerivedStatus, "Change the executable subactivities to update the derived parent state.");
    }

    const isTerminal = isTerminalStatus(activity.status);
    if (change.type === ActivityChangeType.ReopenActivity) {
      if (!isTerminal) throw new PlanError(PlanErrorCode.InvalidTransition, "Only a terminal activity can be reopened.");
      activity.status = ActivityStatus.Pending;
      delete activity.blockedReason;
      delete activity.deferredReason;
      continue;
    }
    if (isTerminal && activity.status !== change.status) {
      throw new PlanError(PlanErrorCode.InvalidTransition, "Reopen the terminal activity before changing its status.");
    }
    if (activity.status === ActivityStatus.Deferred && change.status !== ActivityStatus.Deferred
      && change.status !== ActivityStatus.Pending && change.status !== ActivityStatus.InProgress) {
      throw new PlanError(PlanErrorCode.InvalidTransition, "Resume the deferred activity before changing it to this status.");
    }
    if ((change.status === ActivityStatus.Blocked) !== (change.blockedReason !== undefined)) {
      throw new PlanError(PlanErrorCode.InvalidBlocker, "A blocked activity requires a reason. Only blocked activities have a reason.");
    }
    if ((change.status === ActivityStatus.Deferred) !== (change.deferredReason !== undefined)) {
      throw new PlanError(PlanErrorCode.InvalidDeferral, "A deferred activity requires a reason. Only deferred activities have a deferral reason.");
    }
    activity.status = change.status;
    if (change.blockedReason) activity.blockedReason = change.blockedReason;
    else delete activity.blockedReason;
    if (change.deferredReason) activity.deferredReason = change.deferredReason;
    else delete activity.deferredReason;
  }

  const summary = summarizeActivities(activities);
  if (summary.active.length > 1) throw new PlanError(PlanErrorCode.TooManyActive, "At most one activity may be in progress.");
  return summary;
}
