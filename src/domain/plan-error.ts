/** Catálogo estable y portable de errores propios del producto. */
export const PlanErrorCode = {
  /** La entrada no representa un plan válido. */ InvalidPlan: "invalid_plan",
  /** Falta el contexto de conversación. */ ContextRequired: "context_required",
  /** El cursor no corresponde al estado o plan consultado. */ InvalidCursor: "invalid_cursor",
  /** La clave de idempotencia se reutilizó con otra operación. */ OperationConflict: "operation_conflict",
  /** La revisión de selección no coincide. */ SelectionConflict: "selection_conflict",
  /** Existe una actividad ejecutándose. */ ActiveActivity: "active_activity",
  /** Se requiere decisión explícita para abandonar trabajo pendiente. */ UnfinishedPlan: "unfinished_plan",
  /** No hay plan seleccionado. */ NoActive: "no_active",
  /** El plan solicitado no está seleccionado. */ InactivePlan: "inactive_plan",
  /** La revisión de contenido no coincide. */ RevisionConflict: "revision_conflict",
  /** El plan no está disponible dentro del contexto. */ PlanNotFound: "plan_not_found",
  /** La actividad padre no es una raíz válida. */ InvalidParent: "invalid_parent",
  /** La raíz no puede convertirse en padre. */ InvalidParentConversion: "invalid_parent_conversion",
  /** Se excedió el máximo de subactividades. */ TooManySubactivities: "too_many_subactivities",
  /** El orden no contiene exactamente el grupo completo. */ InvalidActivityOrder: "invalid_activity_order",
  /** La actividad no pertenece al plan. */ ActivityNotFound: "activity_not_found",
  /** El estado del padre se deriva de sus hijos. */ DerivedStatus: "derived_status",
  /** La transición de estado no está permitida. */ InvalidTransition: "invalid_transition",
  /** El motivo de bloqueo no coincide con el estado. */ InvalidBlocker: "invalid_blocker",
  /** El motivo de aplazamiento no coincide con el estado. */ InvalidDeferral: "invalid_deferral",
  /** Hay más de una actividad en ejecución. */ TooManyActive: "too_many_active",
  /** Codex no permite recuperación por referencia manual. */ ManualReferenceUnsupported: "manual_reference_unsupported",
  /** El metadato de contexto tiene formato no válido. */ ContextInvalid: "context_invalid",
  /** SQLite está temporalmente ocupado. */ StorageBusy: "storage_busy",
} as const;

/** Unión de códigos de error derivada del catálogo público. */
export type PlanErrorCode = typeof PlanErrorCode[keyof typeof PlanErrorCode];

/** Error de dominio con código estable para respuestas MCP conocidas. */
export class PlanError extends Error {
  /**
   * Crea un fallo de dominio que puede convertirse en una respuesta de herramienta.
   * @param code Código existente que identifica la regla o precondición rechazada.
   * @param message Explicación técnica segura para devolver al cliente.
   * @param revision Revisión vigente cuando el rechazo es un conflicto de contenido.
   */
  constructor(readonly code: PlanErrorCode, message: string, readonly revision?: number) {
    super(message);
  }
}
