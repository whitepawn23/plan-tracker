/**
 * Adaptador SQLite síncrono para planes, selecciones e historial. Las
 * transacciones son propiedad de cada operación del puerto; una conexión cuyo
 * rollback falla queda invalidada y notifica al servidor para cierre controlado.
 */
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createInput, historyOutput, listOutput, navigationSchema, planSchema, updateInput, type HistoryOutput } from "../domain/contracts.js";
import type { Operation, PlanPersistence, PlanRecord, Selection } from "../domain/plan-store.js";
import type { ListOutput, LookupOutput } from "../domain/contracts.js";
import { migrations } from "./migrations.js";
import { z } from "zod";
import { ActivityChangeType } from "../domain/activity-change-type.js";
import { ActivityStatus } from "../domain/activity-status.js";

/** Límites históricos del formato create persistido; no siguen futuros cambios de entrada. */
const HISTORICAL_CREATE_ROOT_LIMIT = 20;
/** Límite histórico de hijos por raíz, conservado para leer snapshots existentes. */
const HISTORICAL_CREATE_CHILD_LIMIT = 20;
/** Tiempo de espera durante apertura y migración, en milisegundos. */
const SQLITE_STARTUP_BUSY_TIMEOUT_MS = 5_000;
/** Tiempo de espera corto por bloqueo durante el servicio normal, en milisegundos. */
const SQLITE_OPERATION_BUSY_TIMEOUT_MS = 10;
/** Bytes aleatorios usados para crear la clave HMAC persistida. */
const CONTEXT_HMAC_KEY_BYTES = 32;
/** Dígitos hexadecimales producidos por byte al serializar la clave HMAC. */
const HEX_DIGITS_PER_BYTE = 2;

/** Sobre de firma histórica: el contenido se valida según su tipo antes de proyectarse. */
const storedOperationEnvelopeSchema = z.union([
  z.tuple([z.literal("create"), z.string(), z.record(z.string(), z.unknown())]),
  z.tuple([z.literal("update"), z.record(z.string(), z.unknown())]),
  z.tuple([z.literal("update"), z.record(z.string(), z.unknown()), z.union([z.string(), z.null()])]),
]);
/** Valida la forma histórica mínima de una actividad creada antes de campos requeridos actuales. */
const storedCreateInput = createInput.shape.activities.element;
/** Valida hijos históricos que podían omitir la descripción incorporada posteriormente. */
const storedCreateChild = storedCreateInput.shape.subactivities.unwrap().element
  .extend({ description: storedCreateInput.shape.description.optional() });
/** Valida actividades históricas y su descripción opcional sin cambiar el formato almacenado. */
const storedCreateActivity = storedCreateInput.extend({
  description: storedCreateInput.shape.description.optional(),
  subactivities: z.array(storedCreateChild).min(1).max(HISTORICAL_CREATE_CHILD_LIMIT).optional(),
});
/** Datos de creación que admite el historial, incluidos registros anteriores a descripciones obligatorias. */
const storedCreatePayloadSchema = createInput.omit({ operationId: true }).extend({
  description: createInput.shape.description.optional(),
  activities: z.array(storedCreateActivity).min(1).max(HISTORICAL_CREATE_ROOT_LIMIT),
});
/** Entero SQL representable exactamente por JavaScript. */
const sqliteIntegerSchema = z.number().int().safe();
/** Códigos primarios SQLite que representan contención transitoria. */
const sqliteBusyCode = 5;
const sqliteLockedCode = 6;
/** Máscara de bits que extrae el código primario de SQLite. */
const sqlitePrimaryCodeMask = 0xff;
/** Campos de representación SQL requeridos para filas de planes de navegación. */
const navigationRowSchema = z.strictObject({ planId: z.string(), active: sqliteIntegerSchema,
  title: z.string(), description: z.string().nullable() });
/** Campos derivados de SQLite para una fila paginada antes de convertir `active`. */
const listRowSchema = z.strictObject({ planId: z.string(), active: sqliteIntegerSchema, revision: sqliteIntegerSchema,
  createdAt: z.string(), title: z.string(), description: z.string().nullable(), progressPercent: z.number(),
  activityCount: sqliteIntegerSchema, subactivityCount: sqliteIntegerSchema, updatedAt: z.string() });
/** Forma SQL del ancla de cursor antes de reutilizar sus columnas en una consulta. */
const listAnchorSchema = z.strictObject({ planId: z.string(), active: z.union([z.literal(0), z.literal(1)]), createdAt: z.string() });
/** Contrato público usado para validar cada resumen devuelto por las consultas. */
const navigationPlanSchema = navigationSchema.shape.plans.element;
/** Contrato público usado para validar cada elemento paginado. */
const listPlanSchema = listOutput.shape.plans.element;

/** Valida una columna textual obligatoria de SQLite sin coerciones implícitas. */
function requiredText(value: unknown): string {
  return z.string().parse(value);
}

/** Convierte y valida un entero devuelto por SQLite dentro del rango exacto de Number. */
function requiredInteger(value: unknown): number {
  return sqliteIntegerSchema.parse(value);
}

/** Reconoce únicamente errores SQLite BUSY/LOCKED que admiten contención ordinaria. */
export function isSqliteContention(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error) || error.code !== "ERR_SQLITE_ERROR"
    || !("errcode" in error) || typeof error.errcode !== "number") return false;
  const primary = error.errcode & sqlitePrimaryCodeMask;
  return primary === sqliteBusyCode || primary === sqliteLockedCode;
}

/** Error marcador que solo se lanza después de abandonar la transacción fallida. */
export class RetryableSqliteContention extends Error {
  /** Conserva la causa original del motor para diagnóstico interno. */
  constructor(cause: unknown) {
    super("SQLite write contention", { cause });
  }
}

/**
 * Conserva el puerto síncrono de persistencia y es propietario de una conexión.
 * Las escrituras completas, selección e historial se coordinan bajo la
 * transacción abierta por el dominio; no se realizan esperas asíncronas aquí.
 */
export class SqlitePlanPersistence implements PlanPersistence {
  /** Clave privada para derivar contextos sin almacenar identificadores del host. */
  readonly contextKey: Buffer;
  private readonly connection: DatabaseSync;
  /** Causa irreversible que bloquea todo acceso mientras el servicio se cierra. */
  private invalidation?: AggregateError;

  /**
   * Abre la base, aplica migraciones pendientes y recupera o crea la clave HMAC.
   * @param path Ruta SQLite o `:memory:` para almacenamiento desechable.
   * @param onInvalidated Notifica una transacción que no pudo revertirse y dejó la conexión comprometida.
   */
  constructor(path: string, private readonly onInvalidated?: (error: AggregateError) => void) {
    this.connection = new DatabaseSync(path);
    try {
      this.db.exec(`PRAGMA busy_timeout = ${SQLITE_STARTUP_BUSY_TIMEOUT_MS}; PRAGMA foreign_keys = ON;`);
      this.contextKey = this.transaction(() => {
        const current = requiredInteger(this.db.prepare("PRAGMA user_version").get()?.user_version);
        const latestVersion = migrations.at(-1)?.version;
        if (latestVersion === undefined) throw new Error("No SQLite schema migrations are registered.");
        if (current > latestVersion) {
          throw new Error("Database schema is newer than this server.");
        }
        for (const migration of migrations) {
          if (migration.version <= current) continue;
          this.db.exec(migration.sql);
          this.db.exec(`PRAGMA user_version = ${migration.version}`);
        }
        let key = this.db.prepare("SELECT value FROM tracker_config WHERE key = 'context_hmac'").get()?.value;
        if (key === undefined) {
          key = randomBytes(CONTEXT_HMAC_KEY_BYTES).toString("hex");
          this.db.prepare("INSERT INTO tracker_config VALUES ('context_hmac', ?)").run(key);
        }
        if (typeof key !== "string" || key.length !== CONTEXT_HMAC_KEY_BYTES * HEX_DIGITS_PER_BYTE || !/^[0-9a-f]+$/.test(key)) {
          throw new Error("Invalid context key in the SQLite database.");
        }
        return Buffer.from(key, "hex");
      });
      this.db.exec(`PRAGMA busy_timeout = ${SQLITE_OPERATION_BUSY_TIMEOUT_MS}`);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  /** Cierra la conexión propietaria del adaptador. */
  close(): void {
    this.connection.close();
  }

  /** Impide consultas nuevas después de una recuperación transaccional fallida. */
  private get db(): DatabaseSync {
    if (this.invalidation) throw this.invalidation;
    return this.connection;
  }

  /** Ejecuta escritura completa dentro de BEGIN IMMEDIATE/COMMIT. */
  transaction<T>(work: () => T): T {
    return this.inTransaction("BEGIN IMMEDIATE", work);
  }

  /** Ejecuta lecturas relacionadas sobre un snapshot BEGIN/COMMIT coherente. */
  readTransaction<T>(work: () => T): T {
    return this.inTransaction("BEGIN", work);
  }

  /** Administra begin, commit y rollback; jamás reintenta mientras una transacción siga abierta. */
  private inTransaction<T>(begin: string, work: () => T): T {
    try {
      this.db.exec(begin);
    } catch (error) {
      if (begin === "BEGIN IMMEDIATE" && !this.db.isTransaction && isSqliteContention(error)) {
        throw new RetryableSqliteContention(error);
      }
      throw error;
    }
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      // A failed COMMIT is retryable only after a successful rollback.
      if (this.db.isTransaction) {
        try {
          this.db.exec("ROLLBACK");
        } catch (rollbackError) {
          const failure = new AggregateError([error, rollbackError], "Could not roll back SQLite transaction.");
          if (this.db.isTransaction) {
            this.invalidation = failure;
            this.onInvalidated?.(failure);
          }
          throw failure;
        }
        if (begin === "BEGIN IMMEDIATE" && isSqliteContention(error)) {
          throw new RetryableSqliteContention(error);
        }
      }
      throw error;
    }
  }

  /** Lee y valida el último snapshot antes de entregarlo al dominio. */
  find(planId: string): PlanRecord | undefined {
    const row = this.db.prepare(`
      SELECT p.context_key, r.snapshot
      FROM plans p JOIN plan_revisions r ON r.plan_id = p.plan_id
      WHERE p.plan_id = ?
      ORDER BY r.revision DESC LIMIT 1
    `).get(planId);
    if (!row) return undefined;
    return {
      context: row.context_key === null ? undefined : requiredText(row.context_key),
      plan: planSchema.parse(JSON.parse(requiredText(row.snapshot))),
    };
  }

  /** Resuelve la única selección activa garantizada por el índice parcial. */
  findByContext(context: string): string | undefined {
    const row = this.db.prepare("SELECT plan_id FROM plans WHERE context_key = ? AND active = 1").get(context);
    return row ? requiredText(row.plan_id) : undefined;
  }

  /** Comprueba si hay registros asociados aunque ninguno esté seleccionado. */
  hasPlans(context: string): boolean {
    return this.db.prepare("SELECT 1 FROM plans WHERE context_key = ? LIMIT 1").get(context) !== undefined;
  }

  /** Comprueba propiedad y revisión vigente sin materializar el snapshot. */
  findAtRevision(planId: string, revision: number): { context?: string } | undefined {
    const row = this.db.prepare(`
      SELECT context_key FROM plans WHERE plan_id = ? AND
        (SELECT max(revision) FROM plan_revisions WHERE plan_id = plans.plan_id) = ?
    `).get(planId, revision);
    return row && { context: row.context_key === null ? undefined : requiredText(row.context_key) };
  }

  /** Materializa únicamente campos permitidos para navegación del panel. */
  listNavigation(context: string): NonNullable<LookupOutput["navigation"]>["plans"] {
    return this.db.prepare(`
      SELECT p.plan_id AS planId, p.active, json_extract(r.snapshot, '$.title') AS title,
        json_extract(r.snapshot, '$.description') AS description
      FROM plans p JOIN plan_revisions r ON r.plan_id = p.plan_id
        AND r.revision = (SELECT max(revision) FROM plan_revisions WHERE plan_id = p.plan_id)
      WHERE p.context_key = ?
      ORDER BY p.active DESC, json_extract(r.snapshot, '$.createdAt') DESC, p.plan_id DESC
    `).all(context).map((rawRow) => {
      const { description, ...row } = navigationRowSchema.parse(rawRow);
      return navigationPlanSchema.parse({ ...row, ...(description !== null && { description }), active: row.active === 1 });
    });
  }

  /**
   * Obtiene una página según el orden activo/fecha/UUID y cursor de clave
   * compuesta. El CTE limita planes antes de calcular conteos JSON.
   */
  listPlans(context: string, limit: number, afterPlanId?: string): ListOutput["plans"] | undefined {
    const rawAnchor = afterPlanId === undefined ? undefined : this.db.prepare(`
      SELECT p.plan_id AS planId, p.active, json_extract(r.snapshot, '$.createdAt') AS createdAt
      FROM plans p JOIN plan_revisions r ON r.plan_id = p.plan_id
      WHERE p.plan_id = ? AND p.context_key = ?
      ORDER BY r.revision DESC LIMIT 1
    `).get(afterPlanId, context);
    if (afterPlanId !== undefined && !rawAnchor) return undefined;
    const anchor = rawAnchor && listAnchorSchema.parse(rawAnchor);

    // Aplica primero el orden total existente y expande los conteos JSON después de limitar la página.
    return this.db.prepare(`
      WITH page AS MATERIALIZED (
        SELECT p.plan_id AS planId, p.active, r.revision, json_extract(r.snapshot, '$.createdAt') AS createdAt
        FROM plans p JOIN plan_revisions r ON r.plan_id = p.plan_id
          AND r.revision = (SELECT max(revision) FROM plan_revisions WHERE plan_id = p.plan_id)
        WHERE p.context_key = ?
          ${anchor ? "AND (p.active, json_extract(r.snapshot, '$.createdAt'), p.plan_id) < (?, ?, ?)" : ""}
        ORDER BY p.active DESC, createdAt DESC, p.plan_id DESC LIMIT ?
      )
      SELECT page.*,
        json_extract(r.snapshot, '$.title') AS title,
        json_extract(r.snapshot, '$.description') AS description,
        json_extract(r.snapshot, '$.progressPercent') AS progressPercent,
        (SELECT count(*) FROM json_each(r.snapshot, '$.activities')
          WHERE json_type(value, '$.parentActivityId') IS NULL) AS activityCount,
        (SELECT count(*) FROM json_each(r.snapshot, '$.activities')
          WHERE json_type(value, '$.parentActivityId') IS NOT NULL) AS subactivityCount,
        json_extract(r.snapshot, '$.updatedAt') AS updatedAt
      FROM page JOIN plan_revisions r ON r.plan_id = page.planId AND r.revision = page.revision
      ORDER BY page.active DESC, page.createdAt DESC, page.planId DESC
    `).all(context, ...(anchor ? [anchor.active, anchor.createdAt, anchor.planId] : []), limit)
      .map((rawRow) => {
        const { description, subactivityCount, ...row } = listRowSchema.parse(rawRow);
        return listPlanSchema.parse({ ...row, ...(description !== null && { description }),
          ...(subactivityCount > 0 && { subactivityCount }), active: row.active === 1 });
      });
  }

  /** Devuelve la revisión de selección confirmada más reciente del contexto. */
  selectionRevision(context: string): number {
    return requiredInteger(this.db.prepare("SELECT coalesce(max(selection_revision), 0) AS revision FROM plan_selections WHERE context_key = ?")
      .get(context)?.revision);
  }

  /** Lee y valida el resultado persistido de una operación de selección. */
  findSelection(operationId: string): Selection | undefined {
    const row = this.db.prepare(`
      SELECT signature, plan_id AS planId, selection_revision AS selectionRevision, changed
      FROM plan_selections WHERE operation_id = ?
    `).get(operationId);
    if (!row) return undefined;
    const changed = requiredInteger(row.changed);
    if (changed !== 0 && changed !== 1) throw new Error("Invalid persisted selection flag.");
    return { signature: requiredText(row.signature), planId: requiredText(row.planId),
      selectionRevision: requiredInteger(row.selectionRevision), changed: changed === 1 };
  }

  /** Persiste el cambio de selección y su clave idempotente en la transacción exterior. */
  selectPlan(context: string, previous: string | undefined, operationId: string, selection: Selection): void {
    if (selection.changed) {
      this.db.prepare("UPDATE plans SET active = 0 WHERE context_key = ? AND active = 1").run(context);
      const result = this.db.prepare("UPDATE plans SET active = 1 WHERE context_key = ? AND plan_id = ?").run(context, selection.planId);
      if (result.changes !== 1) throw new Error("Cannot select a plan outside the conversation.");
    }
    this.db.prepare("INSERT INTO plan_selections VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
      context, selection.selectionRevision, operationId, selection.signature, previous ?? null,
      selection.planId, new Date().toISOString(), Number(selection.changed),
    );
  }

  /** Lee firma y snapshot de una operación previa para replay exacto. */
  findOperation(operationId: string): Operation | undefined {
    const row = this.db.prepare("SELECT operation, snapshot FROM plan_revisions WHERE operation_id = ?").get(operationId);
    if (!row) return undefined;
    return { signature: requiredText(row.operation), plan: planSchema.parse(JSON.parse(requiredText(row.snapshot))) };
  }

  /**
   * Detecta trabajo previo en snapshots u operaciones para impedir agregar
   * hijos retroactivamente a raíces que ya salieron de pendiente.
   */
  hasActivityWork(planId: string, activityId: string): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM plan_revisions
      WHERE plan_id = ? AND (
        EXISTS (SELECT 1 FROM json_each(snapshot, '$.activities')
          WHERE json_extract(value, '$.activityId') = ? AND json_extract(value, '$.status') <> ?)
        OR EXISTS (SELECT 1 FROM json_each(operation, '$[1].changes')
          WHERE json_extract(value, '$.activityId') = ?
            AND json_extract(value, '$.type') = ? AND json_extract(value, '$.status') <> ?)
      ) LIMIT 1
    `).get(planId, activityId, ActivityStatus.Pending, activityId, ActivityChangeType.SetStatus, ActivityStatus.Pending));
  }

  /**
   * Lee revisiones en orden ascendente y proyecta firmas internas a la forma
   * pública validada, excluyendo claves privadas de contexto.
   */
  listRevisions(planId: string, afterRevision: number, limit: number): HistoryOutput["entries"] {
    const rows = this.db.prepare(`
      SELECT revision, operation_id, operation, snapshot
      FROM plan_revisions WHERE plan_id = ? AND revision > ?
      ORDER BY revision ASC LIMIT ?
    `).all(planId, afterRevision, limit);
    return rows.map((row) => {
      const stored = storedOperationEnvelopeSchema.parse(JSON.parse(requiredText(row.operation)));
      const snapshot = planSchema.parse(JSON.parse(requiredText(row.snapshot)));
      const hierarchy = snapshot.activities.some(({ parentActivityId }) => parentActivityId) ? {
        progressPercent: snapshot.progressPercent,
        activities: snapshot.activities.map(({ activityId, parentActivityId, position, status, subactivityProgress, derivedReason }) =>
          ({ activityId, ...(parentActivityId && { parentActivityId }), position, status,
            ...(subactivityProgress && { subactivityProgress }), ...(derivedReason && { derivedReason }) })),
      } : undefined;
      // La firma de creación también contiene una clave privada de contexto; proyecta solo campos públicos.
      const operation = stored[0] === "create"
        ? (() => {
          const payload = storedCreatePayloadSchema.parse(stored[2]);
          return { type: "create", title: payload.title, objective: payload.objective, activities: payload.activities,
            ...(payload.description !== undefined && { description: payload.description }) };
        })()
        : { type: stored[0], changes: stored[1].changes };
      const revision = sqliteIntegerSchema.parse(row.revision);
      return historyOutput.shape.entries.element.parse({
        revision, operationId: row.operation_id, updatedAt: snapshot.updatedAt, operation,
        ...(hierarchy && { hierarchy }),
      });
    });
  }

  /** Inserta la identidad del plan antes de su primer snapshot en la transacción. */
  insertPlan(planId: string, context?: string): void {
    this.db.prepare("INSERT INTO plans (plan_id, context_key) VALUES (?, ?)").run(planId, context ?? null);
  }

  /** Agrega firma y snapshot completos como una sola revisión persistida. */
  appendRevision(operationId: string, { signature, plan }: Operation): void {
    this.db.prepare(`
      INSERT INTO plan_revisions (plan_id, revision, operation_id, operation, snapshot)
      VALUES (?, ?, ?, ?, ?)
    `).run(plan.planId, plan.revision, operationId, signature, JSON.stringify(plan));
  }
}
