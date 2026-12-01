/** Define esquemas de validación MCP y tipos de dominio derivados de esos esquemas. */
import { z } from "zod";
import { ActivityStatus } from "./activity-status.js";
import { ActivityChangeType } from "./activity-change-type.js";
import { MAX_ACTIVITY_DESCRIPTION_LENGTH, MAX_CHANGES_PER_UPDATE, MAX_DESCRIPTION_LENGTH, MAX_INITIAL_ROOT_ACTIVITIES, MAX_OPERATION_ID_LENGTH, MAX_PAGE_SIZE, MAX_PLAN_DESCRIPTION_LENGTH, MAX_SUBACTIVITIES_PER_PARENT, MAX_TITLE_LENGTH } from "./functional-limits.js";

/** Máximo histórico de raíces persistidas; independiente de límites de nuevas escrituras. */
const HISTORICAL_CREATE_ROOT_LIMIT = 20;
/** Máximo histórico de hijos conservado al proyectar operaciones ya confirmadas. */
const HISTORICAL_CREATE_CHILD_LIMIT = 20;

/** Texto obligatorio de título, recortado y limitado para planes y actividades. */
const title = z.string().trim().min(1).max(MAX_TITLE_LENGTH);
/** Texto de descripción general con límites comunes del producto. */
const description = z.string().trim().min(1).max(MAX_DESCRIPTION_LENGTH);
/** Descripción corta de propósito usada en planes y catálogos. */
const planDescription = z.string().trim().min(1).max(MAX_PLAN_DESCRIPTION_LENGTH)
  .describe("Specific summary of the plan objective that does not merely repeat the title.");
/** Descripción de actividad requerida al crearla, con alcance conciso. */
const activityDescription = z.string().trim().min(1).max(MAX_ACTIVITY_DESCRIPTION_LENGTH)
  .describe("Brief objective and scope, ideally 100–300 characters. Do not include full documents, conversations, or long results.");
/** Campos comunes al leer o registrar actividades existentes. */
const activityDetails = { title, description: activityDescription.optional() };
/** Campos requeridos para una actividad nueva. */
const newActivityDetails = { title, description: activityDescription };
/** Validador del identificador UUID estable de un plan. */
export const planId = z.uuid();
/** Validador interno de UUID para actividades y relaciones. */
const activityId = z.uuid();
/** Clave de idempotencia de una operación de escritura. */
const operationId = z.string().trim().min(1).max(MAX_OPERATION_ID_LENGTH);
/** Revisión positiva de contenido o historial. */
const revision = z.int().positive();
/** Revisión no negativa de selección, cuyo valor inicial es cero. */
const selectionRevision = z.int().nonnegative();
/** Precondiciones opcionales para abandonar la selección actual. */
const switchOptions = {
  expectedSelectionRevision: selectionRevision.optional(),
  replaceUnfinished: z.boolean().optional().describe("Set true only after an explicit decision to leave unfinished work."),
};
/** Estados admitidos por las actividades y los contratos históricos. */
const status = z.enum(ActivityStatus);
/** Recuento entero no negativo empleado por los agregados. */
const count = z.int().nonnegative();
/** Porcentaje expresado entre cero y cien. */
const percent = z.number().min(0).max(100);
/** Forma compartida del progreso agregado. */
const progress = z.strictObject({ completed: count, total: count, percent });
/** Motivos agregados de bloqueo y aplazamiento derivados de hijos. */
const derivedReason = z.strictObject({ blocked: count, deferred: count });
/** Campos calculados opcionales que pueden faltar en snapshots históricos. */
const activityProgressDetails = {
  subactivityProgress: progress.optional(),
  derivedReason: derivedReason.optional(),
};
/** Construye el esquema de subactividades con los mismos límites que su nivel. */
const children = <T extends typeof activityDetails | typeof newActivityDetails>(details: T) =>
  z.array(z.strictObject(details)).min(1).max(MAX_SUBACTIVITIES_PER_PARENT).optional();
/** Valida hijos de operaciones históricas con el límite fijado por el formato persistido. */
const historicalChildren = z.array(z.strictObject(activityDetails)).min(1).max(HISTORICAL_CREATE_CHILD_LIMIT).optional();

/** Contrato de creación; el servidor asigna identificadores y revisiones. */
export const createInput = z.strictObject({
  title,
  description: planDescription,
  objective: description,
  activities: z.array(z.strictObject({ ...newActivityDetails, subactivities: children(newActivityDetails) })).min(1).max(MAX_INITIAL_ROOT_ACTIVITIES),
  operationId,
  ...switchOptions,
});

/** Selector de lectura MCP, con opciones de navegación y recuperación del panel. */
export const getInput = z.strictObject({
  planId: planId.optional().describe("Omit to resolve the plan associated with the current conversation."),
  knownRevision: revision.optional(),
  view: z.literal("panel").optional().describe("Reserved for the panel's correlation probe."),
  includePlans: z.boolean().optional().describe("Include conversation navigation for the panel."),
  manualReference: z.boolean().optional().describe("Advanced panel recovery by reference, available only in ChatGPT Work."),
});

/** Construye el esquema del lote de cambios para creación o actualización. */
function changes<T extends typeof activityDetails | typeof newActivityDetails>(details: T) {
  return z.array(z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal(ActivityChangeType.SetStatus), activityId, status, blockedReason: description.optional(), deferredReason: description.optional() }),
    z.strictObject({ type: z.literal(ActivityChangeType.ReopenActivity), activityId }),
    z.strictObject({
      type: z.literal(ActivityChangeType.AddActivity), ...details,
      parentActivityId: activityId.optional().describe("Add a child to this root. The first child requires a root that has never left pending."),
    }),
    z.strictObject({ type: z.literal(ActivityChangeType.RenameActivity), activityId, title }),
    z.strictObject({
      type: z.literal(ActivityChangeType.SetActivityDescription), activityId,
      description: activityDescription.nullable().describe("New description, or null to remove it."),
    }),
    z.strictObject({
      type: z.literal(ActivityChangeType.ReorderActivities), activityIds: z.array(activityId).min(1),
      parentActivityId: activityId.optional().describe("Reorder only this parent's children. Omit to reorder roots."),
    }),
  ])).min(1).max(MAX_CHANGES_PER_UPDATE);
}

/** Contrato de actualización ordenada y control optimista de revisión. */
export const updateInput = z.strictObject({
  planId: planId.optional(),
  expectedSelectionRevision: selectionRevision.optional().describe("Required when resolving the active plan without planId."),
  expectedRevision: revision,
  operationId,
  changes: changes(newActivityDetails),
});

/** Entrada para presentar el panel de un plan activo o explícito. */
export const panelInput = z.strictObject({ planId: planId.optional() });

/** Cursor de historial ligado a un plan concreto. */
const historyCursor = z.strictObject({ planId, afterRevision: revision });
/** Entrada paginada de historial. */
export const historyInput = z.strictObject({
  planId: planId.optional(),
  cursor: historyCursor.optional(),
  limit: z.int().min(1).max(MAX_PAGE_SIZE).optional(),
});

/** Forma pública de operaciones ya confirmadas en el historial. */
const historyOperation = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("create"),
    ...createInput.omit({ operationId: true, expectedSelectionRevision: true, replaceUnfinished: true }).shape,
    description: planDescription.optional(),
    activities: z.array(z.strictObject({ ...activityDetails, subactivities: historicalChildren })).min(1).max(HISTORICAL_CREATE_ROOT_LIMIT),
  }),
  z.strictObject({
    type: z.literal("update"),
    changes: changes(activityDetails),
  }),
]);

/** Snapshot histórico y cursor opcional de la página siguiente. */
export const historyOutput = z.strictObject({
  planId,
  entries: z.array(z.strictObject({
    revision,
    updatedAt: z.iso.datetime(),
    operationId,
    operation: historyOperation,
    hierarchy: z.strictObject({
      progressPercent: percent,
      activities: z.array(z.strictObject({
        activityId, parentActivityId: activityId.optional(), position: z.int().positive(), status,
        ...activityProgressDetails,
      })),
    }).optional(),
  })),
  nextCursor: historyCursor.nullable(),
});

/** Esquema de actividad completa, incluidos los campos derivados del servidor. */
const activity = z.strictObject({
  activityId,
  parentActivityId: activityId.optional(),
  ...activityDetails,
  position: z.int().positive(),
  status,
  blockedReason: description.optional(),
  deferredReason: description.optional(),
  ...activityProgressDetails,
});

/** Fuente de verdad del plan compartida por almacenamiento, servidor y panel. */
export const planSchema = z.strictObject({
  planId,
  title,
  description: planDescription.optional(),
  objective: description,
  activities: z.array(activity),
  revision,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  progressPercent: percent,
  activityProgress: progress.optional().describe("Progress over root activities. Historical snapshots may omit the counts."),
  currentActivityId: activityId.nullable(),
});

/** Resultados discriminados de una lectura MCP. */
export const readOutput = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("snapshot"), plan: planSchema }),
  z.strictObject({ status: z.literal("unchanged"), planId, revision }),
  z.strictObject({ status: z.literal("unbound") }),
  z.strictObject({ status: z.literal("no_active") }),
]);

/** Campos de navegación que no cargan snapshots completos. */
const navigationPlan = z.strictObject({ planId, title, description: planDescription.optional(), active: z.boolean() });
/** Catálogo de navegación con la revisión de selección que lo produjo. */
export const navigationSchema = z.strictObject({
  selectionRevision,
  plans: z.array(navigationPlan),
});
/** Respuesta de lectura con catálogo opcional para el selector del panel. */
export const lookupOutput = z.strictObject({
  result: readOutput,
  selectionRevision: selectionRevision.optional(),
  navigation: navigationSchema.optional(),
});
/** Cursor de listado invalidado por un cambio en la revisión de selección. */
const listCursor = z.strictObject({ planId, selectionRevision });
/** Entrada de paginación de planes. */
export const listInput = z.strictObject({ cursor: listCursor.optional(), limit: z.int().min(1).max(MAX_PAGE_SIZE).optional() });
/** Resumen de planes y cursor de navegación de una conversación. */
export const listOutput = z.strictObject({
  selectionRevision,
  plans: z.array(navigationPlan.extend({
    progressPercent: planSchema.shape.progressPercent,
    activityCount: z.int().nonnegative(),
    subactivityCount: count.optional(),
    createdAt: planSchema.shape.createdAt,
    updatedAt: planSchema.shape.updatedAt,
    revision,
  })),
  nextCursor: listCursor.nullable(),
});
/** Entrada idempotente para seleccionar un plan existente. */
export const activateInput = z.strictObject({ planId, operationId, ...switchOptions });
/** Resultado de activación y revisión de selección. */
export const activateOutput = z.strictObject({ planId, selectionRevision, changed: z.boolean() });

/** Snapshot completo derivado del esquema Zod del plan. */
export type Plan = z.infer<typeof planSchema>;
/** Entrada de creación derivada de su esquema Zod. */
export type CreateInput = z.infer<typeof createInput>;
/** Entrada de actualización derivada de su esquema Zod. */
export type UpdateInput = z.infer<typeof updateInput>;
/** Unión de resultados de lectura derivada del esquema. */
export type ReadOutput = z.infer<typeof readOutput>;
/** Entrada de historial derivada de su esquema. */
export type HistoryInput = z.infer<typeof historyInput>;
/** Salida de historial derivada de su esquema. */
export type HistoryOutput = z.infer<typeof historyOutput>;
/** Entrada de listado derivada de su esquema. */
export type ListInput = z.infer<typeof listInput>;
/** Salida de listado derivada de su esquema. */
export type ListOutput = z.infer<typeof listOutput>;
/** Entrada de activación derivada de su esquema. */
export type ActivateInput = z.infer<typeof activateInput>;
/** Resultado de activación derivado de su esquema. */
export type ActivateOutput = z.infer<typeof activateOutput>;
/** Respuesta de lectura con navegación derivada de su esquema. */
export type LookupOutput = z.infer<typeof lookupOutput>;

/**
 * Cuenta progreso sobre el nivel recibido, excluyendo canceladas del total.
 * @param activities Actividades a contar; se leen sin modificar.
 * @returns Total, completadas y porcentaje redondeado a una décima.
 */
export function activityProgress(activities: readonly Plan["activities"][number][]) {
  let completed = 0;
  let total = 0;
  for (const { status } of activities) {
    if (status !== ActivityStatus.Cancelled) total += 1;
    if (status === ActivityStatus.Completed) completed += 1;
  }
  return { completed, total, percent: total ? Math.round(completed * 1000 / total) / 10 : 0 };
}
