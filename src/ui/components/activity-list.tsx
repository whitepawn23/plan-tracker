/** Presents activities, derived states, descriptions, and hierarchical progress. */
import { ActivityStatus } from "../../domain/activity-status.js";
import { useState } from "react";
import type { Plan } from "../../domain/contracts.js";
import { activityStatuses, formatPercent } from "./activity-status.js";

/** Activity type projected by the panel contract. */
export type Activity = Plan["activities"][number];

/** List properties; the session plan is the source of truth. */
export interface ActivityListProps {
  /** Snapshot whose hierarchy and progress are displayed. */
  plan: Plan;
}

/** Renders root activities and subactivities with expansion local to each plan. */
export function ActivityList({ plan }: ActivityListProps) {
  const [initialRoots] = useState(() => new Set(plan.activities
    .filter(({ parentActivityId, subactivityProgress, status }) =>
      !parentActivityId && !subactivityProgress && status === ActivityStatus.InProgress)
    .map(({ activityId }) => activityId)));
  const [expansion, setExpansion] = useState<Record<string, boolean>>({});
  /** Distinguishes child-group expansion from an activity description. */
  const groupKey = (id: string) => `group-${id}`;
  const openByDefault = new Set(initialRoots);
  const groups = new Map<string, Activity[]>();
  for (const activity of plan.activities) {
    const { activityId, parentActivityId, status } = activity;
    if (!parentActivityId) continue;
    const siblings = groups.get(parentActivityId);
    if (siblings) siblings.push(activity);
    else groups.set(parentActivityId, [activity]);
    if (status === ActivityStatus.InProgress) {
      openByDefault.add(groupKey(parentActivityId));
      openByDefault.add(activityId);
    }
  }
  /** Manual expansion takes precedence over defaults for active work. */
  const isOpen = (id: string) => expansion[id] ?? openByDefault.has(id);
  const expandable = [
    ...plan.activities.filter(({ description }) => description !== undefined).map(({ activityId }) => activityId),
    ...Array.from(groups.keys(), groupKey),
  ];
  const allExpanded = expandable.every(isOpen);

  /** Updates all rows in one expansion action within a single state change. */
  function setActivityExpansion(ids: string[], open: boolean) {
    setExpansion((previous) => ({ ...previous, ...Object.fromEntries(ids.map((id) => [id, open])) }));
  }

  /** Builds shared content for a root activity or subactivity. */
  function details(activity: Activity) {
    const { activityId, description, derivedReason } = activity;
    const open = isOpen(activityId);
    const descriptionId = `activity-description-${activityId}`;
    const reason = derivedReason && [
      derivedReason.blocked && `${derivedReason.blocked} ${derivedReason.blocked === 1 ? "blocked subactivity" : "blocked subactivities"}`,
      derivedReason.deferred && `${derivedReason.deferred} ${derivedReason.deferred === 1 ? "deferred subactivity" : "deferred subactivities"}`,
    ].filter(Boolean).join(" · ");
    return <>
      {description === undefined
        ? <span className="activity-title">{activity.title}</span>
        : <button className="activity-title activity-toggle" type="button" aria-expanded={open}
          aria-controls={descriptionId} onClick={() => setActivityExpansion([activityId], !open)}>
          {activity.title}<span aria-hidden="true">{open ? "▾" : "▸"}</span>
        </button>}
      <span className="activity-status">{activityStatuses[activity.status].label}</span>
      {activity.blockedReason && <p className="blocker">{activity.blockedReason}</p>}
      {activity.deferredReason && <p className="deferral">{activity.deferredReason}</p>}
      {reason && <p className={`derived-reason ${activity.status === ActivityStatus.Blocked ? "blocker" : "deferral"}`}>{reason}</p>}
      {description !== undefined && <p id={descriptionId} className="activity-description" hidden={!open}>
        {description}
      </p>}
    </>;
  }

  return <>
    {expandable.length > 0 && <button className="link activity-toggle-all" type="button"
      onClick={() => setActivityExpansion(expandable, !allExpanded)}>
      {allExpanded ? "Collapse all" : "Expand all"}
    </button>}
    <ol className="activities">
      {plan.activities.filter(({ parentActivityId }) => !parentActivityId).map((activity) => {
        const { activityId, subactivityProgress } = activity;
        const key = groupKey(activityId);
        const open = isOpen(key);
        return <li key={activityId} className={subactivityProgress ? `${activity.status} activity-parent` : activity.status}>
          <span className="activity-icon" aria-hidden="true">{activityStatuses[activity.status].icon}</span>
          <div className="activity-body">
            {details(activity)}
            {subactivityProgress && <>
              <button className="subactivity-toggle" type="button" aria-expanded={open} aria-controls={key}
                aria-label={`${activity.title}, ${subactivityProgress.completed} of ${subactivityProgress.total} subactivities, ${formatPercent.format(subactivityProgress.percent / 100)}`}
                onClick={() => setActivityExpansion([key], !open)}>
                <span>{subactivityProgress.completed} of {subactivityProgress.total} {subactivityProgress.total === 1 ? "subactivity" : "subactivities"}</span>
                <strong>{formatPercent.format(subactivityProgress.percent / 100)}</strong>
                <span aria-hidden="true">{open ? "▾" : "▸"}</span>
              </button>
              <progress className="subactivity-progress" aria-label={`Completed subactivities for ${activity.title}`}
                value={subactivityProgress.percent} max={100} />
              <ol className="subactivities" id={key} hidden={!open}>
                {groups.get(activityId)?.map((child) => <li key={child.activityId} className={child.status}>
                  <span className="activity-icon" aria-hidden="true">{activityStatuses[child.status].icon}</span>
                  <div className="activity-body">{details(child)}</div>
                </li>)}
              </ol>
            </>}
          </div>
        </li>;
      })}
    </ol>
  </>;
}
