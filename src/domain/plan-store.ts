/** Coordina reglas de plan con precondiciones persistidas y límites transaccionales. */
import { randomUUID } from "node:crypto";
import { createInput } from "./contracts.js";
import { ActivityStatus } from "./activity-status.js";
import { ActivityChangeType } from "./activity-change-type.js";
import { summarizeActivities } from "./activity-hierarchy.js";
import { applyActivityChanges } from "./activity-updates.js";
import { PlanError } from "./plan-error.js";
import { PlanErrorCode } from "./plan-error.js";
import { DEFAULT_PAGE_SIZE } from "./functional-limits.js";
import type { ActivateInput, ActivateOutput, CreateInput, HistoryInput, HistoryOutput, ListInput, ListOutput, LookupOutput, Plan, ReadOutput, UpdateInput } from "./contracts.js";

/** Conserva el import público histórico del error en el módulo de PlanStore. */
export { PlanError } from "./plan-error.js";

/** Snapshot y contexto dueño que la persistencia devuelve al coordinador. */
export type PlanRecord = { plan: Plan; context?: string };
/** Firma canónica y resultado original de una escritura idempotente. */
export type Operation = { signature: string; plan: Plan };
/** Resultado de selección confirmado, ligado a su firma de operación. */
export type Selection = ActivateOutput & { signature: string };
/** Resultado interno de escritura e indicación de replay exacto. */
type WriteResult = { plan: Plan; replayed: boolean };

/**
 * Puerto síncrono de persistencia utilizado mientras PlanStore conserva la transacción.
 * Las operaciones de escritura dentro de `transaction` deben ser atómicas en conjunto.
 */
export interface PlanPersistence {
  /** Ejecuta el callback dentro de una transacción de escritura. */
  transaction<T>(work: () => T): T;
  /** Ejecuta lecturas relacionadas sobre un mismo snapshot. */
  readTransaction<T>(work: () => T): T;
  /** Lee un snapshot y su contexto propietario. */
  find(planId: string): PlanRecord | undefined;
  /** Resuelve el plan seleccionado en un contexto. */
  findByContext(context: string): string | undefined;
  /** Busca el resultado persistido de una operación de contenido. */
  findOperation(operationId: string): Operation | undefined;
  /** Indica si una raíz registró trabajo en sus revisiones previas. */
  hasActivityWork(planId: string, activityId: string): boolean;
  /** Comprueba si un contexto conserva planes aunque no haya selección activa. */
  hasPlans(context: string): boolean;
  /** Comprueba existencia y propiedad en una revisión concreta. */
  findAtRevision(planId: string, revision: number): { context?: string } | undefined;
  /** Lee resúmenes mínimos para el selector del panel. */
  listNavigation(context: string): NonNullable<LookupOutput["navigation"]>["plans"];
  /** Lee una página de planes en el orden definido por el adaptador. */
  listPlans(context: string, limit: number, afterPlanId?: string): ListOutput["plans"] | undefined;
  /** Lee la revisión optimista de selección de un contexto. */
  selectionRevision(context: string): number;
  /** Busca el replay de una operación de selección. */
  findSelection(operationId: string): Selection | undefined;
  /** Persiste selección y operación asociada en la misma transacción. */
  selectPlan(context: string, previous: string | undefined, operationId: string, selection: Selection): void;
  /** Registra el nuevo plan antes de asociar su snapshot inicial. */
  insertPlan(planId: string, context?: string): void;
  /** Agrega una revisión con su operación y snapshot completos. */
  appendRevision(operationId: string, operation: Operation): void;
  /** Lee revisiones confirmadas a partir de un cursor. */
  listRevisions(planId: string, afterRevision: number, limit: number): HistoryOutput["entries"];
}

/** Orquesta selección, control de acceso, revisiones e idempotencia de los planes. */
export class PlanStore {
  /**
   * Recibe el puerto transaccional que conserva planes y revisiones.
   * @param persistence Adaptador de persistencia síncrono para la operación actual.
   */
  constructor(private readonly persistence: PlanPersistence) {}

  /**
   * Valida y crea un plan dentro de una sola transacción de escritura.
   * @param input Datos validados contra el esquema de creación.
   * @param context Contexto propietario que recibirá el plan activo.
   * @returns Snapshot creado y si la solicitud fue un replay exacto.
   * @throws {PlanError} Si falta contexto, la operación colisiona o no se puede cambiar de plan.
   */
  create(input: CreateInput, context?: string): WriteResult {
    const validated = createInput.safeParse(input);
    if (!validated.success) throw new PlanError(PlanErrorCode.InvalidPlan, "The plan must have valid activities and at most one level of subactivities.");
    return this.persistence.transaction(() => this.createPlan(validated.data, context));
  }

  /**
   * Crea snapshot, revisión inicial y selección asociada; solo se llama en transacción.
   * @param input Entrada normalizada de creación.
   * @param context Contexto que debe quedar asociado al plan.
   * @returns Snapshot creado o recuperado por replay.
   */
  private createPlan(input: CreateInput, context?: string): WriteResult {
    if (!context) throw new PlanError(PlanErrorCode.ContextRequired, "Conversation context is required to create a plan.");
    const { operationId, ...payload } = input;
    const signature = JSON.stringify(["create", context, payload]);
    const retry = this.replay(operationId, signature);
    if (retry) return { plan: retry, replayed: true };
    const previous = this.persistence.findByContext(context);
    const selectionRevision = this.checkSwitch(context, previous, input);

    const createdAt = new Date().toISOString();
    const activities = payload.activities.flatMap<Plan["activities"][number]>(({ subactivities, ...details }, index) => {
      const activityId = randomUUID();
      return [
        { ...details, activityId, position: index + 1, status: ActivityStatus.Pending },
        ...(subactivities ?? []).map((child, position) => ({
          ...child, activityId: randomUUID(), parentActivityId: activityId, position: position + 1, status: ActivityStatus.Pending,
        })),
      ];
    });
    const summary = summarizeActivities(activities);
    const plan: Plan = {
      planId: randomUUID(),
      title: payload.title,
      description: payload.description,
      objective: payload.objective,
      activities: summary.activities,
      revision: 1,
      createdAt,
      updatedAt: createdAt,
      progressPercent: summary.progress.percent,
      activityProgress: summary.progress,
      currentActivityId: null,
    };
    this.persistence.insertPlan(plan.planId, context);
    this.persistence.appendRevision(operationId, { signature, plan });
    this.persistence.selectPlan(context, previous, operationId, {
      signature, planId: plan.planId, selectionRevision: selectionRevision + 1, changed: true,
    });
    return { plan, replayed: false };
  }

  /**
   * Lee snapshot y navegación desde un mismo snapshot transaccional.
   * @param planId UUID opcional; si falta se resuelve el plan seleccionado del contexto.
   * @param context Contexto del solicitante; puede faltar para lecturas manuales admitidas.
   * @param knownRevision Si coincide, evita materializar y devolver un snapshot sin cambios.
   * @param includePlans Incluye catálogo de navegación cuando hay contexto.
   * @param allowManualReference Excepción explícita de acceso de solo lectura.
   * @returns Resultado de lectura, revisión de selección y navegación opcional.
   */
  lookup(planId: string | undefined, context: string | undefined, knownRevision?: number, includePlans = false,
    allowManualReference?: (owner?: string) => boolean): LookupOutput {
    return this.persistence.readTransaction(() => {
      const result = this.read(planId, context, knownRevision, allowManualReference);
      if (!context) return { result };
      const selectionRevision = this.persistence.selectionRevision(context);
      return { result, selectionRevision, ...(includePlans && { navigation: {
        selectionRevision, plans: this.persistence.listNavigation(context),
      } }) };
    });
  }

  /**
   * Resuelve snapshot o respuesta sin cambios después de validar acceso al contexto.
   * @param planId UUID explícito o vacío para resolver por contexto.
   * @param context Contexto propietario esperado.
   * @param knownRevision Revisión que el lector ya conserva.
   * @param allowManualReference Excepción limitada de lectura manual.
   * @returns Snapshot, respuesta sin cambios, ausencia de plan o falta de asociación.
   */
  read(planId: string | undefined, context: string | undefined, knownRevision?: number,
    allowManualReference?: (owner?: string) => boolean): ReadOutput {
    const selectedId = planId ?? (context && this.persistence.findByContext(context));
    if (!selectedId) return { status: context && this.persistence.hasPlans(context) ? "no_active" : "unbound" };
    if (knownRevision !== undefined) {
      const record = this.persistence.findAtRevision(selectedId, knownRevision);
      if (record) {
        this.requireAccess(record.context, context, allowManualReference);
        return { status: "unchanged", planId: selectedId, revision: knownRevision };
      }
    }
    return { status: "snapshot", plan: this.find(selectedId, context, allowManualReference).plan };
  }

  /**
   * Enumera planes con cursor ligado a la revisión de selección observada.
   * @param input Límite y cursor devueltos por la página anterior.
   * @param context Contexto que delimita el catálogo.
   * @returns Página y cursor siguiente, o error si la selección invalidó el cursor.
   */
  list(input: ListInput, context?: string): ListOutput {
    if (!context) throw new PlanError(PlanErrorCode.ContextRequired, "Conversation context is required to list plans.");
    return this.persistence.readTransaction(() => {
      const selectionRevision = this.persistence.selectionRevision(context);
      const { cursor, limit = DEFAULT_PAGE_SIZE } = input;
      /** Construye el error común para cursores obsoletos o ajenos a la página. */
      const invalidCursor = () => new PlanError(PlanErrorCode.InvalidCursor, "Restart the list after a change in plan selection.");
      if (cursor && cursor.selectionRevision !== selectionRevision) throw invalidCursor();
      const page = this.persistence.listPlans(context, limit + 1, cursor?.planId);
      if (!page) throw invalidCursor();
      const hasMore = page.length > limit;
      if (hasMore) page.pop();
      return { selectionRevision, plans: page, nextCursor: hasMore
        ? { planId: page.at(-1)!.planId, selectionRevision } : null };
    });
  }

  /**
   * Activa un plan existente con control de selección y replay idempotente.
   * @param input Plan, clave de operación y revisión esperada de selección.
   * @param context Contexto propietario que debe contener el plan.
   * @returns Selección vigente y si realmente cambió.
   * @throws {PlanError} Por acceso, colisión de operación o precondiciones de cambio.
   */
  activate(input: ActivateInput, context?: string): ActivateOutput {
    if (!context) throw new PlanError(PlanErrorCode.ContextRequired, "Conversation context is required to activate a plan.");
    return this.persistence.transaction(() => {
      const { operationId, ...payload } = input;
      const signature = JSON.stringify(["activate", context, payload]);
      this.find(input.planId, context);
      const replay = this.persistence.findSelection(operationId);
      if (replay || this.persistence.findOperation(operationId)) {
        if (replay?.signature !== signature) throw new PlanError(PlanErrorCode.OperationConflict, "Use a fresh operationId.");
        const { signature: _, ...result } = replay;
        return result;
      }
      const previous = this.persistence.findByContext(context);
      const changed = previous !== input.planId;
      const selectionRevision = changed ? this.checkSwitch(context, previous, input) + 1 : this.persistence.selectionRevision(context);
      const result = { planId: input.planId, changed, selectionRevision };
      this.persistence.selectPlan(context, previous, operationId, { signature, ...result });
      return result;
    });
  }

  /**
   * Comprueba revisión y reglas de abandono del plan actual antes de cambiar selección.
   * @param context Contexto cuya selección se protege.
   * @param previous UUID actualmente seleccionado, si existe.
   * @param input Revisión de selección y decisión para reemplazar trabajo pendiente.
   * @returns Revisión de selección que debe avanzar al confirmar el cambio.
   * @throws {PlanError} Si hay conflicto, actividad activa o trabajo sin decisión explícita.
   */
  private checkSwitch(context: string, previous: string | undefined, input: {
    expectedSelectionRevision?: number; replaceUnfinished?: boolean;
  }): number {
    const revision = this.persistence.selectionRevision(context);
    if ((previous || input.expectedSelectionRevision !== undefined) && input.expectedSelectionRevision !== revision) {
      throw new PlanError(PlanErrorCode.SelectionConflict, "Read the current selection revision before switching plans.");
    }
    if (!previous) return revision;
    const { plan } = this.find(previous, context);
    if (plan.activities.some(({ status, subactivityProgress }) => status === ActivityStatus.InProgress && !subactivityProgress)) {
      throw new PlanError(PlanErrorCode.ActiveActivity, "Transition the activity in progress before switching plans.");
    }
    if (!input.replaceUnfinished && plan.activities.some(({ status, parentActivityId }) =>
      !parentActivityId && status !== ActivityStatus.Completed && status !== ActivityStatus.Cancelled)) {
      throw new PlanError(PlanErrorCode.UnfinishedPlan, "An explicit decision is required to leave the active plan unfinished.");
    }
    return revision;
  }

  /**
   * Resuelve y modifica el plan activo dentro de la transacción que agrega su revisión.
   * @param input Lote ordenado, clave idempotente y revisión esperada.
   * @param context Contexto requerido cuando se resuelve por selección activa.
   * @returns Snapshot actualizado y si se recuperó por replay.
   * @throws {PlanError} Si hay conflicto de acceso, selección, revisión u operación.
   */
  update(input: UpdateInput, context?: string): WriteResult {
    return this.persistence.transaction(() => this.updatePlan(input, context));
  }

  /**
   * Lee historial confirmado de un plan con cursor acotado a su revisión vigente.
   * @param input Plan opcional, cursor y límite de página.
   * @param context Contexto propietario para resolver la selección activa.
   * @returns Operaciones confirmadas y cursor siguiente del mismo plan.
   * @throws {PlanError} Si no existe plan activo, el acceso falla o el cursor no es válido.
   */
  history(input: HistoryInput, context?: string): HistoryOutput {
    const { cursor, limit = DEFAULT_PAGE_SIZE } = input;
    const planId = input.planId ?? (context && this.persistence.findByContext(context));
    if (!planId) throw new PlanError(PlanErrorCode.NoActive, "There is no active plan in this conversation.");
    const record = this.find(planId, context);
    if (cursor && (cursor.planId !== planId || cursor.afterRevision > record.plan.revision)) {
      throw new PlanError(PlanErrorCode.InvalidCursor, "Cursor is not valid for this plan.");
    }

    const entries = this.persistence.listRevisions(planId, cursor?.afterRevision ?? 0, limit + 1);
    if (entries.length <= limit) return { planId, entries, nextCursor: null };
    entries.pop();
    return { planId, entries, nextCursor: { planId, afterRevision: entries[limit - 1].revision } };
  }

  /**
   * Coordina replay, acceso, selección y revisión antes de delegar la mutación ordenada.
   * La consulta de trabajo histórico y el agregado de revisión permanecen en la
   * transacción abierta por `update`; una excepción descarta el lote completo.
   */
  private updatePlan(input: UpdateInput, context?: string): WriteResult {
    const { operationId, ...payload } = input;
    const implicit = input.planId === undefined;
    const signature = JSON.stringify(implicit ? ["update", payload, context] : ["update", payload]);
    if (implicit && !context) throw new PlanError(PlanErrorCode.ContextRequired, "Conversation context is required to resolve the active plan.");
    // An exact retry keeps its original result even after the selection changes.
    if (!implicit) this.find(input.planId!, context);
    const retry = this.replay(operationId, signature);
    if (retry) return { plan: retry, replayed: true };
    if ((implicit || input.expectedSelectionRevision !== undefined)
      && input.expectedSelectionRevision !== this.persistence.selectionRevision(context!)) {
      throw new PlanError(PlanErrorCode.SelectionConflict, "Read the current selection revision before updating.");
    }
    const planId = input.planId ?? this.persistence.findByContext(context!);
    if (!planId) throw new PlanError(PlanErrorCode.NoActive, "There is no active plan in this conversation.");
    const record = this.find(planId, context);
    if (record.context && this.persistence.findByContext(record.context) !== planId) {
      throw new PlanError(PlanErrorCode.InactivePlan, "Activate the plan before updating activities.");
    }
    const previous = record.plan;
    if (previous.revision !== input.expectedRevision) {
      throw new PlanError(PlanErrorCode.RevisionConflict, "Read the latest revision before retrying.", previous.revision);
    }

    const rootsWithoutChildren = new Set(previous.activities
      .filter(({ parentActivityId }) => !parentActivityId)
      .map(({ activityId }) => activityId));
    for (const { parentActivityId } of previous.activities) {
      if (parentActivityId) rootsWithoutChildren.delete(parentActivityId);
    }
    const candidateRoots = new Set(input.changes.flatMap((change) =>
      change.type === ActivityChangeType.AddActivity && change.parentActivityId ? [change.parentActivityId] : []));
    const historicalWork = new Set([...candidateRoots].filter((activityId) =>
      rootsWithoutChildren.has(activityId) && this.persistence.hasActivityWork(planId, activityId)));
    const { activities, active, progress } = applyActivityChanges(previous.activities, input.changes, historicalWork);
    const plan: Plan = {
      ...previous,
      activities,
      revision: previous.revision + 1,
      updatedAt: new Date().toISOString(),
      progressPercent: progress.percent,
      activityProgress: progress,
      currentActivityId: active[0]?.activityId ?? null,
    };
    this.persistence.appendRevision(operationId, { signature, plan });
    return { plan, replayed: false };
  }

  /**
   * Lee un plan y exige el contexto dueño, salvo excepción de lectura explícita.
   * @param planId UUID solicitado.
   * @param context Contexto que debe ser propietario.
   * @param allowManualReference Excepción de lectura de solo snapshot.
   * @returns Registro del plan después de comprobar acceso.
   * @throws {PlanError} Usa `plan_not_found` para UUID inexistente o ajeno.
   */
  private find(planId: string, context?: string, allowManualReference?: (owner?: string) => boolean): PlanRecord {
    const record = this.persistence.find(planId);
    if (!record) throw new PlanError(PlanErrorCode.PlanNotFound, "Plan is unavailable in this context.");
    this.requireAccess(record.context, context, allowManualReference);
    return record;
  }

  /**
   * Oculta planes ajenos como no encontrados para no revelar su existencia.
   * @param owner Contexto asociado al registro.
   * @param context Contexto del solicitante.
   * @param allowManualReference Excepción explícita de lectura limitada.
   * @throws {PlanError} Si la política no permite leer el registro.
   */
  private requireAccess(owner?: string, context?: string, allowManualReference?: (owner?: string) => boolean): void {
    if ((!context || owner !== context) && !allowManualReference?.(owner)) {
      throw new PlanError(PlanErrorCode.PlanNotFound, "Plan is unavailable in this context.");
    }
  }

  /**
   * Devuelve un resultado exacto o rechaza reutilizar su clave con otro payload.
   * @param operationId Clave consultada en el historial de escrituras.
   * @param signature Representación canónica de operación y destino.
   * @returns Snapshot anterior o undefined si la operación es nueva.
   * @throws {PlanError} Si la clave ya identifica otra escritura o selección.
   */
  private replay(operationId: string, signature: string): Plan | undefined {
    const previous = this.persistence.findOperation(operationId);
    if ((previous && previous.signature !== signature) || (!previous && this.persistence.findSelection(operationId))) {
      throw new PlanError(PlanErrorCode.OperationConflict, "Use a fresh operationId for a different request.");
    }
    return previous?.plan;
  }
}
