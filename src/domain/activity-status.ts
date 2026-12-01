/** Catálogo de estados de actividad compartido por dominio, transporte y panel. */
export const ActivityStatus = {
  /** Actividad aún no iniciada. */
  Pending: "pending",
  /** Actividad actualmente en ejecución. */
  InProgress: "in_progress",
  /** Actividad completada. */
  Completed: "completed",
  /** Actividad bloqueada por un impedimento. */
  Blocked: "blocked",
  /** Actividad aplazada de forma explícita. */
  Deferred: "deferred",
  /** Actividad cancelada. */
  Cancelled: "cancelled",
} as const;

/** Unión de valores admitidos por el catálogo de estados. */
export type ActivityStatusValue = typeof ActivityStatus[keyof typeof ActivityStatus];

/** Indica si un estado representa el fin del ciclo activo de una actividad. */
export function isTerminalStatus(status: ActivityStatusValue): boolean {
  return status === ActivityStatus.Completed || status === ActivityStatus.Cancelled;
}
