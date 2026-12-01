/** Aplica lotes ordenados de cambios de actividad sobre estructuras de propiedad local. */
import { randomUUID } from "node:crypto";
import { ActivityStatus, isTerminalStatus } from "./activity-status.js";
import { ActivityChangeType } from "./activity-change-type.js";
import { MAX_SUBACTIVITIES_PER_PARENT } from "./functional-limits.js";
import { PlanErrorCode } from "./plan-error.js";
import { summarizeActivities } from "./activity-hierarchy.js";
import { PlanError } from "./plan-error.js";
import type { Plan, UpdateInput } from "./contracts.js";

/** Una acción de actividad derivada directamente del esquema de actualización. */
export type ActivityChange = UpdateInput["changes"][number];

/** Resultado de la aplicación ordenada con jerarquía y progreso ya derivados. */
export type ActivityUpdate = ReturnType<typeof summarizeActivities>;

/**
 * Aplica cambios en orden a una copia de las actividades y valida invariantes finales.
 * Reabrir solo admite actividades terminales y limpia motivos; aplazadas solo pueden
 * continuar a aplazado, pendiente o en curso. Bloqueos/aplazamientos requieren su
 * motivo exclusivo. Los padres derivan estado/progreso de sus hijos y solo puede
 * quedar una hoja en curso. La atomicidad persistente la aporta PlanStore.
 * No modifica el array ni los objetos de `previousActivities`. Crea un array y copias superficiales
 * de sus actividades; los valores objeto anidados conservan referencias compartidas con la entrada.
 * El lote muta solo propiedades superiores de las copias y nunca los valores anidados. El resultado
 * posee nuevas actividades superiores, aunque sus valores anidados pueden seguir compartidos; un
 * consumidor que los mute también mutaría esos valores de entrada. `randomUUID()` asigna IDs nuevos,
 * por lo que las incorporaciones no son estrictamente deterministas.
 * @param previousActivities Actividades del snapshot vigente.
 * @param changes Acciones ya validadas sintácticamente, en el orden solicitado.
 * @param historicalWork IDs de raíces sin hijos que registraron trabajo en revisiones anteriores.
 * @returns Actividades ordenadas, hojas ejecutables y progreso derivado del lote.
 * @throws {PlanError} Cuando una acción referencia datos inválidos o rompe una regla de dominio.
 */
export function applyActivityChanges(
  previousActivities: Plan["activities"],
  changes: ActivityChange[],
  historicalWork: ReadonlySet<string>,
): ActivityUpdate {
  // Esta copia es la única estructura que las acciones del lote pueden mutar.
  const activities = previousActivities.map((activity) => ({ ...activity }));
  const byId = new Map(activities.map((activity) => [activity.activityId, activity]));
  const stagedWork = new Set<string>();

  /** @param id UUID que debe identificar una raíz existente del lote. */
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
        if (siblings.length === 0 && (parent.status !== ActivityStatus.Pending || stagedWork.has(parentActivityId)
          || historicalWork.has(parentActivityId))) {
          throw new PlanError(PlanErrorCode.InvalidParentConversion, "Only a pending activity with no prior state changes can receive its first subactivity.");
        }
        if (siblings.length >= MAX_SUBACTIVITIES_PER_PARENT) throw new PlanError(PlanErrorCode.TooManySubactivities, `A root can contain up to ${MAX_SUBACTIVITIES_PER_PARENT} subactivities.`);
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
    if (change.type === ActivityChangeType.RenameActivity) {
      activity.title = change.title;
      continue;
    }
    if (change.type === ActivityChangeType.SetActivityDescription) {
      if (change.description === null) delete activity.description;
      else activity.description = change.description;
      continue;
    }
    if (activities.some(({ parentActivityId }) => parentActivityId === activity.activityId)) {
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
    if (change.status !== ActivityStatus.Pending) stagedWork.add(activity.activityId);
    if (change.blockedReason) activity.blockedReason = change.blockedReason;
    else delete activity.blockedReason;
    if (change.deferredReason) activity.deferredReason = change.deferredReason;
    else delete activity.deferredReason;
  }

  const summary = summarizeActivities(activities);
  if (summary.active.length > 1) throw new PlanError(PlanErrorCode.TooManyActive, "At most one activity may be in progress.");
  return summary;
}
