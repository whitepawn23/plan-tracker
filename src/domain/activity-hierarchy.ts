/** Deriva jerarquía y progreso sin modificar actividades recibidas. */
import { ActivityStatus, isTerminalStatus } from "./activity-status.js";
import { activityProgress, type Plan } from "./contracts.js";

/** Tipo de una actividad del snapshot, conservado desde el esquema compartido. */
type Activity = Plan["activities"][number];

/**
 * Calcula el estado agregado de un padre a partir de sus hijos.
 * Precedencia: cancelados todos, completados todos, en curso, pendientes,
 * y finalmente bloqueados o aplazados con sus recuentos derivados.
 * @param children Hijos directos del mismo padre.
 * @returns Estado y progreso que reemplazan los campos derivados del padre.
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
 * Ordena raíces e hijos por posición, y calcula estados, actividad en curso y progreso.
 * No ordena ni modifica el array ni los objetos recibidos. Las raíces derivadas son
 * nuevas proyecciones; las demás entradas comparten referencias y la salida es de lectura.
 * @param activities Actividades planas con relaciones y posiciones válidas.
 * @returns Vista jerárquica lista para snapshot y contadores agregados.
 */
export function summarizeActivities(activities: readonly Activity[]) {
  const groups = new Map<string, Activity[]>();
  for (const activity of activities) {
    if (!activity.parentActivityId) continue;
    const siblings = groups.get(activity.parentActivityId);
    if (siblings) siblings.push(activity);
    else groups.set(activity.parentActivityId, [activity]);
  }
  /** Compara posiciones sin cambiar el orden de la fuente. */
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
