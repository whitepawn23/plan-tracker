/** Presentación localizada de estados compartidos por el resumen y la lista de actividades. */
import { ActivityStatus } from "../../domain/activity-status.js";
import type { Plan } from "../../domain/contracts.js";

/** Metadatos visuales y etiquetas en español para todos los estados del dominio. */
export const activityStatuses = {
  [ActivityStatus.Completed]: { label: "Completada", plural: "completadas", icon: "✓" },
  [ActivityStatus.InProgress]: { label: "En ejecución", plural: "en ejecución", icon: "◐" },
  [ActivityStatus.Deferred]: { label: "Aplazada", plural: "aplazadas", icon: "◷" },
  [ActivityStatus.Pending]: { label: "Pendiente", plural: "pendientes", icon: "○" },
  [ActivityStatus.Blocked]: { label: "Bloqueada", plural: "bloqueadas", icon: "!" },
  [ActivityStatus.Cancelled]: { label: "Cancelada", plural: "canceladas", icon: "×" },
} satisfies Record<Plan["activities"][number]["status"], { label: string; plural: string; icon: string }>;

/** Formatea porcentajes para la configuración regional española del panel. */
export const formatPercent = new Intl.NumberFormat("es", { style: "percent", maximumFractionDigits: 1 });
