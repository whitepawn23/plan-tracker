/** Coordinates plan rules with persisted preconditions and transaction boundaries. */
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

/** Preserves the historical public error import from the PlanStore module. */
export { PlanError } from "./plan-error.js";

/** Snapshot and owning context returned from persistence to the coordinator. */
export type PlanRecord = { plan: Plan; context?: string };
/** Canonical signature and original result of an idempotent write. */
export type Operation = { signature: string; plan: Plan };
/** Confirmed selection result, bound to its operation signature. */
export type Selection = ActivateOutput & { signature: string };
/** Internal write result and indicator for an exact replay. */
type WriteResult = { plan: Plan; replayed: boolean };

/**
 * Synchronous persistence port used while PlanStore owns the transaction.
 * Write operations inside `transaction` must be atomic as a group.
 */
export interface PlanPersistence {
  /** Runs the callback inside a write transaction. */
  transaction<T>(work: () => T): T;
  /** Runs related reads against the same snapshot. */
  readTransaction<T>(work: () => T): T;
  /** Reads a snapshot and its owning context. */
  find(planId: string): PlanRecord | undefined;
  /** Resolves the selected plan in a context. */
  findByContext(context: string): string | undefined;
  /** Finds the persisted result of a content operation. */
  findOperation(operationId: string): Operation | undefined;
  /** Whether a root recorded work in its earlier revisions. */
  hasActivityWork(planId: string, activityId: string): boolean;
  /** Checks whether a context has plans even without an active selection. */
  hasPlans(context: string): boolean;
  /** Checks existence and ownership at a specific revision. */
  findAtRevision(planId: string, revision: number): { context?: string } | undefined;
  /** Reads minimal summaries for the panel selector. */
  listNavigation(context: string): NonNullable<LookupOutput["navigation"]>["plans"];
  /** Reads a page of plans in the order defined by the adapter. */
  listPlans(context: string, limit: number, afterPlanId?: string): ListOutput["plans"] | undefined;
  /** Reads a context's optimistic selection revision. */
  selectionRevision(context: string): number;
  /** Finds the replay result of a selection operation. */
  findSelection(operationId: string): Selection | undefined;
  /** Persists selection and its operation in the same transaction. */
  selectPlan(context: string, previous: string | undefined, operationId: string, selection: Selection): void;
  /** Registers a new plan before associating its initial snapshot. */
  insertPlan(planId: string, context?: string): void;
  /** Appends a revision with its complete operation and snapshot. */
  appendRevision(operationId: string, operation: Operation): void;
  /** Reads committed revisions starting from a cursor. */
  listRevisions(planId: string, afterRevision: number, limit: number): HistoryOutput["entries"];
}

/** Orchestrates plan selection, access checks, revisions, and idempotency. */
export class PlanStore {
  /**
   * Receives the transactional port that stores plans and revisions.
   * @param persistence Synchronous persistence adapter for the current operation.
   */
  constructor(private readonly persistence: PlanPersistence) {}

  /**
   * Validates and creates a plan inside a single write transaction.
   * @param input Data validated against the creation schema.
   * @param context Owning context that will receive the active plan.
   * @returns Created snapshot and whether the request was an exact replay.
   * @throws {PlanError} If context is missing, the operation conflicts, or the plan cannot be switched.
   */
  create(input: CreateInput, context?: string): WriteResult {
    const validated = createInput.safeParse(input);
    if (!validated.success) throw new PlanError(PlanErrorCode.InvalidPlan, "The plan must have valid activities and at most one level of subactivities.");
    return this.persistence.transaction(() => this.createPlan(validated.data, context));
  }

  /**
   * Creates the snapshot, initial revision, and associated selection; called only in a transaction.
   * @param input Normalized creation input.
   * @param context Context to associate with the plan.
   * @returns Created snapshot or the snapshot recovered by replay.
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
   * Reads the snapshot and navigation data from one transactional snapshot.
   * @param planId Optional UUID; when absent, resolves the plan selected in the context.
   * @param context Requesting context; may be absent for supported manual reads.
   * @param knownRevision When it matches, avoids materializing an unchanged snapshot.
   * @param includePlans Includes navigation catalog when a context is available.
   * @param allowManualReference Explicit read-only access exception.
   * @returns Read result, selection revision, and optional navigation data.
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
   * Resolves a snapshot or unchanged response after validating context access.
   * @param planId Explicit UUID, or absent to resolve by context.
   * @param context Expected owning context.
   * @param knownRevision Revision already held by the reader.
   * @param allowManualReference Limited manual-read exception.
   * @returns Snapshot, unchanged response, no-plan result, or unbound result.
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
   * Lists plans using a cursor bound to the observed selection revision.
   * @param input Limit and cursor returned by the previous page.
   * @param context Context that bounds the catalog.
   * @returns Page and next cursor, or an error if selection invalidated the cursor.
   */
  list(input: ListInput, context?: string): ListOutput {
    if (!context) throw new PlanError(PlanErrorCode.ContextRequired, "Conversation context is required to list plans.");
    return this.persistence.readTransaction(() => {
      const selectionRevision = this.persistence.selectionRevision(context);
      const { cursor, limit = DEFAULT_PAGE_SIZE } = input;
      /** Builds the shared error for stale cursors or cursors outside the page. */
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
   * Activates an existing plan with selection control and idempotent replay.
   * @param input Plan, operation key, and expected selection revision.
   * @param context Owning context that must contain the plan.
   * @returns Current selection and whether it actually changed.
   * @throws {PlanError} For access failures, operation conflicts, or switch preconditions.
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
   * Checks revision and current-plan abandonment rules before changing selection.
   * @param context Context whose selection is protected.
   * @param previous Currently selected UUID, if any.
   * @param input Selection revision and decision to replace unfinished work.
   * @returns Selection revision to advance when the switch is committed.
   * @throws {PlanError} For conflicts, active activities, or unfinished work without an explicit decision.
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
   * Resolves and updates the active plan within the transaction that appends its revision.
   * @param input Ordered batch, idempotency key, and expected revision.
   * @param context Required context when resolving the active selection.
   * @returns Updated snapshot and whether it was recovered by replay.
   * @throws {PlanError} For access, selection, revision, or operation conflicts.
   */
  update(input: UpdateInput, context?: string): WriteResult {
    return this.persistence.transaction(() => this.updatePlan(input, context));
  }

  /**
   * Reads committed plan history with a cursor bounded by its current revision.
   * @param input Optional plan, cursor, and page limit.
   * @param context Owning context used to resolve the active selection.
   * @returns Committed operations and the next cursor for the same plan.
   * @throws {PlanError} If no plan is active, access fails, or the cursor is invalid.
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
   * Coordinates replay, access, selection, and revision checks before applying the ordered mutation.
   * Historical-work lookup and revision append remain inside the transaction opened by `update`;
   * an exception rolls back the entire batch.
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
   * Reads a plan and requires its owning context unless an explicit read exception applies.
   * @param planId Requested UUID.
   * @param context Context that must own the plan.
   * @param allowManualReference Snapshot-only read exception.
   * @returns Plan record after access has been checked.
   * @throws {PlanError} Uses `plan_not_found` for missing or foreign UUIDs.
   */
  private find(planId: string, context?: string, allowManualReference?: (owner?: string) => boolean): PlanRecord {
    const record = this.persistence.find(planId);
    if (!record) throw new PlanError(PlanErrorCode.PlanNotFound, "Plan is unavailable in this context.");
    this.requireAccess(record.context, context, allowManualReference);
    return record;
  }

  /**
   * Hides foreign plans as not found to avoid revealing their existence.
   * @param owner Context associated with the record.
   * @param context Requesting context.
   * @param allowManualReference Explicit limited-read exception.
   * @throws {PlanError} If policy does not allow reading the record.
   */
  private requireAccess(owner?: string, context?: string, allowManualReference?: (owner?: string) => boolean): void {
    if ((!context || owner !== context) && !allowManualReference?.(owner)) {
      throw new PlanError(PlanErrorCode.PlanNotFound, "Plan is unavailable in this context.");
    }
  }

  /**
   * Returns an exact result or rejects reuse of its key with another payload.
   * @param operationId Key queried in the write history.
   * @param signature Canonical representation of the operation and target.
   * @returns Previous snapshot, or undefined when the operation is new.
   * @throws {PlanError} If the key already identifies another write or selection.
   */
  private replay(operationId: string, signature: string): Plan | undefined {
    const previous = this.persistence.findOperation(operationId);
    if ((previous && previous.signature !== signature) || (!previous && this.persistence.findSelection(operationId))) {
      throw new PlanError(PlanErrorCode.OperationConflict, "Use a fresh operationId for a different request.");
    }
    return previous?.plan;
  }
}
