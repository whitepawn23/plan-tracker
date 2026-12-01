/** Discriminadores estables de las operaciones sobre actividades. */
export const ActivityChangeType = {
  /** Cambia el estado de una actividad hoja. */
  SetStatus: "set_status",
  /** Reabre una actividad terminal. */
  ReopenActivity: "reopen_activity",
  /** Incorpora una raíz o subactividad. */
  AddActivity: "add_activity",
  /** Cambia el título de una actividad. */
  RenameActivity: "rename_activity",
  /** Cambia o elimina la descripción de una actividad. */
  SetActivityDescription: "set_activity_description",
  /** Cambia el orden de un grupo de actividades. */
  ReorderActivities: "reorder_activities",
} as const;

/** Unión de discriminadores serializados admitidos por los contratos. */
export type ActivityChangeTypeValue = typeof ActivityChangeType[keyof typeof ActivityChangeType];
