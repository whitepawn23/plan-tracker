/** Stable, portable catalog of product errors. */
export const PlanErrorCode = {
  /** Input does not represent a valid plan. */ InvalidPlan: "invalid_plan",
  /** Conversation context is missing. */ ContextRequired: "context_required",
  /** Cursor does not match the queried state or plan. */ InvalidCursor: "invalid_cursor",
  /** Idempotency key was reused for another operation. */ OperationConflict: "operation_conflict",
  /** Selection revision does not match. */ SelectionConflict: "selection_conflict",
  /** An activity is in progress. */ ActiveActivity: "active_activity",
  /** An explicit decision is required before leaving unfinished work. */ UnfinishedPlan: "unfinished_plan",
  /** No plan is selected. */ NoActive: "no_active",
  /** Requested plan is not selected. */ InactivePlan: "inactive_plan",
  /** Content revision does not match. */ RevisionConflict: "revision_conflict",
  /** Plan is unavailable in this context. */ PlanNotFound: "plan_not_found",
  /** Parent activity is not a valid root. */ InvalidParent: "invalid_parent",
  /** Legacy code for first-subactivity conversions rejected by older runtimes. */ InvalidParentConversion: "invalid_parent_conversion",
  /** Maximum number of subactivities was exceeded. */ TooManySubactivities: "too_many_subactivities",
  /** Order does not contain exactly the full group. */ InvalidActivityOrder: "invalid_activity_order",
  /** Activity does not belong to the plan. */ ActivityNotFound: "activity_not_found",
  /** Parent status is derived from its children. */ DerivedStatus: "derived_status",
  /** Status transition is not allowed. */ InvalidTransition: "invalid_transition",
  /** Blocker reason does not match the status. */ InvalidBlocker: "invalid_blocker",
  /** Deferral reason does not match the status. */ InvalidDeferral: "invalid_deferral",
  /** Legacy code for parallel activity updates rejected by older runtimes. */ TooManyActive: "too_many_active",
  /** Codex does not support manual-reference recovery. */ ManualReferenceUnsupported: "manual_reference_unsupported",
  /** Context metadata has an invalid format. */ ContextInvalid: "context_invalid",
  /** SQLite is temporarily busy. */ StorageBusy: "storage_busy",
} as const;

/** Error-code union inferred from the public catalog. */
export type PlanErrorCode = typeof PlanErrorCode[keyof typeof PlanErrorCode];

/** Domain error with a stable code for known MCP responses. */
export class PlanError extends Error {
  /**
   * Creates a domain failure that can be converted into a tool response.
   * @param code Existing code identifying the rejected rule or precondition.
   * @param message Safe technical explanation returned to the client.
   * @param revision Current revision when the rejection is a content conflict.
   */
  constructor(readonly code: PlanErrorCode, message: string, readonly revision?: number) {
    super(message);
  }
}
