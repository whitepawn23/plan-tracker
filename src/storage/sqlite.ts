/**
 * Synchronous SQLite adapter for plans, selections, and history. Transactions
 * belong to each port operation; a connection whose rollback fails is marked
 * invalid and notifies the server for controlled shutdown.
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

/** Historical limits of the persisted create format; these do not follow future input changes. */
const HISTORICAL_CREATE_ROOT_LIMIT = 20;
/** Historical child limit per root, retained to read existing snapshots. */
const HISTORICAL_CREATE_CHILD_LIMIT = 20;
/** Open and migration timeout, in milliseconds. */
const SQLITE_STARTUP_BUSY_TIMEOUT_MS = 5_000;
/** Short lock wait during normal service, in milliseconds. */
const SQLITE_OPERATION_BUSY_TIMEOUT_MS = 10;
/** Random bytes used to create the persisted HMAC key. */
const CONTEXT_HMAC_KEY_BYTES = 32;
/** Hexadecimal digits produced per byte when serializing the HMAC key. */
const HEX_DIGITS_PER_BYTE = 2;

/** Historical signature envelope; content is validated by type before projection. */
const storedOperationEnvelopeSchema = z.union([
  z.tuple([z.literal("create"), z.string(), z.record(z.string(), z.unknown())]),
  z.tuple([z.literal("update"), z.record(z.string(), z.unknown())]),
  z.tuple([z.literal("update"), z.record(z.string(), z.unknown()), z.union([z.string(), z.null()])]),
]);
/** Validates the historical minimum shape of an activity created before current required fields. */
const storedCreateInput = createInput.shape.activities.element;
/** Validates historical children that could omit the description added later. */
const storedCreateChild = storedCreateInput.shape.subactivities.unwrap().element
  .extend({ description: storedCreateInput.shape.description.optional() });
/** Validates historical activities and their optional descriptions without changing the stored format. */
const storedCreateActivity = storedCreateInput.extend({
  description: storedCreateInput.shape.description.optional(),
  subactivities: z.array(storedCreateChild).min(1).max(HISTORICAL_CREATE_CHILD_LIMIT).optional(),
});
/** Creation data accepted by history, including records from before descriptions were required. */
const storedCreatePayloadSchema = createInput.omit({ operationId: true }).extend({
  description: createInput.shape.description.optional(),
  activities: z.array(storedCreateActivity).min(1).max(HISTORICAL_CREATE_ROOT_LIMIT),
});
/** SQL integer exactly representable by JavaScript. */
const sqliteIntegerSchema = z.number().int().safe();
/** SQLite primary codes that represent transient contention. */
const sqliteBusyCode = 5;
const sqliteLockedCode = 6;
/** Bit mask that extracts SQLite's primary code. */
const sqlitePrimaryCodeMask = 0xff;
/** SQL projection fields required for plan navigation rows. */
const navigationRowSchema = z.strictObject({ planId: z.string(), active: sqliteIntegerSchema,
  title: z.string(), description: z.string().nullable() });
/** SQLite-derived fields for a paginated row before converting `active`. */
const listRowSchema = z.strictObject({ planId: z.string(), active: sqliteIntegerSchema, revision: sqliteIntegerSchema,
  createdAt: z.string(), title: z.string(), description: z.string().nullable(), progressPercent: z.number(),
  activityCount: sqliteIntegerSchema, subactivityCount: sqliteIntegerSchema, updatedAt: z.string() });
/** SQL shape of the cursor anchor before reusing its columns in a query. */
const listAnchorSchema = z.strictObject({ planId: z.string(), active: z.union([z.literal(0), z.literal(1)]), createdAt: z.string() });
/** Public contract used to validate each summary returned by queries. */
const navigationPlanSchema = navigationSchema.shape.plans.element;
/** Public contract used to validate each paginated item. */
const listPlanSchema = listOutput.shape.plans.element;

/** Validates a required SQLite text column without implicit coercion. */
function requiredText(value: unknown): string {
  return z.string().parse(value);
}

/** Converts and validates an integer returned by SQLite within the exact Number range. */
function requiredInteger(value: unknown): number {
  return sqliteIntegerSchema.parse(value);
}

/** Recognizes only SQLite BUSY/LOCKED errors that permit ordinary contention handling. */
export function isSqliteContention(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error) || error.code !== "ERR_SQLITE_ERROR"
    || !("errcode" in error) || typeof error.errcode !== "number") return false;
  const primary = error.errcode & sqlitePrimaryCodeMask;
  return primary === sqliteBusyCode || primary === sqliteLockedCode;
}

/** Marker error thrown only after leaving the failed transaction. */
export class RetryableSqliteContention extends Error {
  /** Preserves the original engine cause for internal diagnostics. */
  constructor(cause: unknown) {
    super("SQLite write contention", { cause });
  }
}

/**
 * Implements the synchronous persistence port and owns one connection.
 * Complete writes, selection, and history are coordinated under the
 * transaction opened by the domain; no asynchronous waits occur here.
 */
export class SqlitePlanPersistence implements PlanPersistence {
  /** Private key for deriving contexts without storing host identifiers. */
  readonly contextKey: Buffer;
  private readonly connection: DatabaseSync;
  /** Irreversible cause that blocks all access while the service shuts down. */
  private invalidation?: AggregateError;

  /**
   * Opens the database, applies pending migrations, and recovers or creates the HMAC key.
   * @param path SQLite path or `:memory:` for disposable storage.
   * @param onInvalidated Notifies when a transaction could not be rolled back and left the connection compromised.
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

  /** Closes the connection owned by the adapter. */
  close(): void {
    this.connection.close();
  }

  /** Prevents new queries after failed transaction recovery. */
  private get db(): DatabaseSync {
    if (this.invalidation) throw this.invalidation;
    return this.connection;
  }

  /** Runs a complete write inside BEGIN IMMEDIATE/COMMIT. */
  transaction<T>(work: () => T): T {
    return this.inTransaction("BEGIN IMMEDIATE", work);
  }

  /** Runs related reads over a consistent BEGIN/COMMIT snapshot. */
  readTransaction<T>(work: () => T): T {
    return this.inTransaction("BEGIN", work);
  }

  /** Manages begin, commit, and rollback; never retries while a transaction remains open. */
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

  /** Reads and validates the latest snapshot before returning it to the domain. */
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

  /** Resolves the only active selection guaranteed by the partial index. */
  findByContext(context: string): string | undefined {
    const row = this.db.prepare("SELECT plan_id FROM plans WHERE context_key = ? AND active = 1").get(context);
    return row ? requiredText(row.plan_id) : undefined;
  }

  /** Checks whether associated records exist even when none is selected. */
  hasPlans(context: string): boolean {
    return this.db.prepare("SELECT 1 FROM plans WHERE context_key = ? LIMIT 1").get(context) !== undefined;
  }

  /** Checks ownership and current revision without materializing the snapshot. */
  findAtRevision(planId: string, revision: number): { context?: string } | undefined {
    const row = this.db.prepare(`
      SELECT context_key FROM plans WHERE plan_id = ? AND
        (SELECT max(revision) FROM plan_revisions WHERE plan_id = plans.plan_id) = ?
    `).get(planId, revision);
    return row && { context: row.context_key === null ? undefined : requiredText(row.context_key) };
  }

  /** Materializes only fields allowed for panel navigation. */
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
   * Retrieves a page using active/date/UUID order and a compound-key cursor.
   * The CTE limits plans before calculating JSON counts.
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

    // Apply the existing total order first, then expand JSON counts after limiting the page.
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

  /** Returns the most recent committed selection revision for the context. */
  selectionRevision(context: string): number {
    return requiredInteger(this.db.prepare("SELECT coalesce(max(selection_revision), 0) AS revision FROM plan_selections WHERE context_key = ?")
      .get(context)?.revision);
  }

  /** Reads and validates the persisted result of a selection operation. */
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

  /** Persists the selection change and its idempotency key in the outer transaction. */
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

  /** Reads the signature and snapshot of a previous operation for exact replay. */
  findOperation(operationId: string): Operation | undefined {
    const row = this.db.prepare("SELECT operation, snapshot FROM plan_revisions WHERE operation_id = ?").get(operationId);
    if (!row) return undefined;
    return { signature: requiredText(row.operation), plan: planSchema.parse(JSON.parse(requiredText(row.snapshot))) };
  }

  /**
   * Detects prior work in snapshots or operations to prevent retroactively
   * adding children to roots that have left the pending state.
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
   * Reads revisions in ascending order and projects internal signatures to the
   * validated public shape, excluding private context keys.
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
      // The creation signature also contains a private context key; project only public fields.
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

  /** Inserts the plan identity before its first snapshot in the transaction. */
  insertPlan(planId: string, context?: string): void {
    this.db.prepare("INSERT INTO plans (plan_id, context_key) VALUES (?, ?)").run(planId, context ?? null);
  }

  /** Appends the complete signature and snapshot as one persisted revision. */
  appendRevision(operationId: string, { signature, plan }: Operation): void {
    this.db.prepare(`
      INSERT INTO plan_revisions (plan_id, revision, operation_id, operation, snapshot)
      VALUES (?, ?, ?, ?, ?)
    `).run(plan.planId, plan.revision, operationId, signature, JSON.stringify(plan));
  }
}
