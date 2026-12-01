/** Presenta actividades, estados derivados, descripciones y progreso jerárquico. */
import { ActivityStatus } from "../../domain/activity-status.js";
import { useState } from "react";
import type { Plan } from "../../domain/contracts.js";
import { activityStatuses, formatPercent } from "./activity-status.js";

/** Actividad proyectada por el contrato del panel. */
export type Activity = Plan["activities"][number];

/** Propiedades de la lista; el plan de la sesión es su fuente de verdad. */
export interface ActivityListProps {
  /** Snapshot cuya jerarquía y progreso se muestran. */
  plan: Plan;
}

/** Renderiza raíces y subactividades con expansión local por plan. */
export function ActivityList({ plan }: ActivityListProps) {
  const [initialActivity] = useState(() => plan.activities.find(({ activityId, parentActivityId }) =>
    !parentActivityId && activityId === plan.currentActivityId)?.activityId);
  const [expansion, setExpansion] = useState<Record<string, boolean>>({});
  const currentChild = plan.activities.find(({ activityId, parentActivityId }) =>
    parentActivityId && activityId === plan.currentActivityId);
  const groups = new Map<string, Activity[]>();
  for (const activity of plan.activities) {
    if (!activity.parentActivityId) continue;
    const siblings = groups.get(activity.parentActivityId);
    if (siblings) siblings.push(activity);
    else groups.set(activity.parentActivityId, [activity]);
  }
  /** Distingue la expansión del grupo hijo de la descripción de una actividad. */
  const groupKey = (id: string) => `group-${id}`;
  /** Combina la expansión explícita con la apertura inicial del trabajo activo. */
  const isOpen = (id: string) => expansion[id] ?? (
    id === (currentChild?.parentActivityId && groupKey(currentChild.parentActivityId))
    || id === currentChild?.activityId
    || id === initialActivity
  );
  const expandable = [
    ...plan.activities.filter(({ description }) => description !== undefined).map(({ activityId }) => activityId),
    ...Array.from(groups.keys(), groupKey),
  ];
  const allExpanded = expandable.every(isOpen);

  /** Actualiza en un único estado las filas incluidas en una acción de expansión. */
  function setActivityExpansion(ids: string[], open: boolean) {
    setExpansion((previous) => ({ ...previous, ...Object.fromEntries(ids.map((id) => [id, open])) }));
  }

  /** Construye el contenido común de una actividad raíz o hija. */
  function details(activity: Activity) {
    const { activityId, description, derivedReason } = activity;
    const open = isOpen(activityId);
    const descriptionId = `activity-description-${activityId}`;
    const reason = derivedReason && [
      derivedReason.blocked && `${derivedReason.blocked} ${derivedReason.blocked === 1 ? "subactividad bloqueada" : "subactividades bloqueadas"}`,
      derivedReason.deferred && `${derivedReason.deferred} ${derivedReason.deferred === 1 ? "subactividad aplazada" : "subactividades aplazadas"}`,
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
      {allExpanded ? "Contraer todas" : "Expandir todas"}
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
                aria-label={`${activity.title}, ${subactivityProgress.completed} de ${subactivityProgress.total} subactividades, ${formatPercent.format(subactivityProgress.percent / 100)}`}
                onClick={() => setActivityExpansion([key], !open)}>
                <span>{subactivityProgress.completed} de {subactivityProgress.total} {subactivityProgress.total === 1 ? "subactividad" : "subactividades"}</span>
                <strong>{formatPercent.format(subactivityProgress.percent / 100)}</strong>
                <span aria-hidden="true">{open ? "▾" : "▸"}</span>
              </button>
              <progress className="subactivity-progress" aria-label={`Subactividades completadas de ${activity.title}`}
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
