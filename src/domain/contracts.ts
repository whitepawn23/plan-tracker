/** Defines MCP validation schemas and domain types inferred from those schemas. */
import { z } from "zod";
import { ActivityStatus } from "./activity-status.js";
import { ActivityChangeType } from "./activity-change-type.js";
import { MAX_ACTIVITY_DESCRIPTION_LENGTH, MAX_CHANGES_PER_UPDATE, MAX_DESCRIPTION_LENGTH, MAX_INITIAL_ROOT_ACTIVITIES, MAX_OPERATION_ID_LENGTH, MAX_PAGE_SIZE, MAX_PLAN_DESCRIPTION_LENGTH, MAX_SUBACTIVITIES_PER_PARENT, MAX_TITLE_LENGTH } from "./functional-limits.js";

/** Historical maximum for persisted roots; independent of new-write limits. */
const HISTORICAL_CREATE_ROOT_LIMIT = 20;
/** Historical maximum for children when projecting already-confirmed operations. */
const HISTORICAL_CREATE_CHILD_LIMIT = 20;

/** Required title text, trimmed and length-limited for plans and activities. */
const title = z.string().trim().min(1).max(MAX_TITLE_LENGTH);
/** General description text with shared product limits. */
const description = z.string().trim().min(1).max(MAX_DESCRIPTION_LENGTH);
/** Concise purpose description used in plans and catalogs. */
const planDescription = z.string().trim().min(1).max(MAX_PLAN_DESCRIPTION_LENGTH)
  .describe("Specific summary of the plan objective that does not merely repeat the title.");
/** Required concise-scope activity description used when creating an activity. */
const activityDescription = z.string().trim().min(1).max(MAX_ACTIVITY_DESCRIPTION_LENGTH)
  .describe("Brief objective and scope, ideally 100–300 characters. Do not include full documents, conversations, or long results.");
/** Fields shared when reading or recording existing activities. */
const activityDetails = { title, description: activityDescription.optional() };
/** Required fields for a new activity. */
const newActivityDetails = { title, description: activityDescription };
/** Validator for a stable plan UUID. */
export const planId = z.uuid();
/** Opaque signature provided to an already opened Work panel. */
export const panelReadGrant = z.string().regex(/^\d{1,15}\.[a-f0-9]{64}$/u);
/** Internal UUID validator for activities and relationships. */
const activityId = z.uuid();
/** Idempotency key for a write operation. */
const operationId = z.string().trim().min(1).max(MAX_OPERATION_ID_LENGTH);
/** Positive content or history revision. */
const revision = z.int().positive();
/** Non-negative selection revision, initially zero. */
const selectionRevision = z.int().nonnegative();
/** Optional preconditions for leaving the current selection. */
const switchOptions = {
  expectedSelectionRevision: selectionRevision.optional(),
  replaceUnfinished: z.boolean().optional().describe("Set true only after an explicit decision to leave unfinished work."),
};
/** Statuses accepted by activities and historical contracts. */
const status = z.enum(ActivityStatus);
/** Non-negative integer count used by aggregates. */
const count = z.int().nonnegative();
/** Percentage expressed from zero through one hundred. */
const percent = z.number().min(0).max(100);
/** Shared shape for aggregated progress. */
const progress = z.strictObject({ completed: count, total: count, percent });
/** Aggregated blocker and deferral reasons derived from children. */
const derivedReason = z.strictObject({ blocked: count, deferred: count });
/** Optional computed fields that may be missing from historical snapshots. */
const activityProgressDetails = {
  subactivityProgress: progress.optional(),
  derivedReason: derivedReason.optional(),
};
/** Builds the subactivity schema with the same limits as its level. */
const children = <T extends typeof activityDetails | typeof newActivityDetails>(details: T) =>
  z.array(z.strictObject(details)).min(1).max(MAX_SUBACTIVITIES_PER_PARENT).optional();
/** Validates children in historical operations using the persisted-format limit. */
const historicalChildren = z.array(z.strictObject(activityDetails)).min(1).max(HISTORICAL_CREATE_CHILD_LIMIT).optional();

/** Creation contract; the server assigns identifiers and revisions. */
export const createInput = z.strictObject({
  title,
  description: planDescription,
  objective: description,
  activities: z.array(z.strictObject({ ...newActivityDetails, subactivities: children(newActivityDetails) })).min(1).max(MAX_INITIAL_ROOT_ACTIVITIES),
  operationId,
  ...switchOptions,
});

/** MCP read selector with panel navigation and recovery options. */
export const getInput = z.strictObject({
  planId: planId.optional().describe("Omit to resolve the plan associated with the current conversation."),
  knownRevision: revision.optional(),
  view: z.literal("panel").optional().describe("Reserved for reads from the plan panel."),
  includePlans: z.boolean().optional().describe("Include conversation navigation for the panel."),
  manualReference: z.boolean().optional().describe("Advanced panel recovery by reference, available only in ChatGPT Work."),
  panelReadGrant: panelReadGrant.optional().describe("Signed reference returned when an authorized Work panel opens."),
  navigationReference: z.strictObject({ planId, grant: panelReadGrant }).optional()
    .describe("Opening plan and signed reference for read-only navigation in its Work conversation."),
});

/** Builds the change-batch schema for creation or update. */
function changes<T extends typeof activityDetails | typeof newActivityDetails>(details: T) {
  return z.array(z.discriminatedUnion("type", [
    z.strictObject({ type: z.literal(ActivityChangeType.SetStatus), activityId, status, blockedReason: description.optional(), deferredReason: description.optional() }),
    z.strictObject({ type: z.literal(ActivityChangeType.ReopenActivity), activityId }),
    z.strictObject({
      type: z.literal(ActivityChangeType.AddActivity), ...details,
      parentActivityId: activityId.optional().describe("Add a pending child to this root, regardless of the root's status."),
    }),
    z.strictObject({ type: z.literal(ActivityChangeType.RenameActivity), activityId, title })
      .describe("A changed title reopens a completed executable activity as pending."),
    z.strictObject({
      type: z.literal(ActivityChangeType.SetActivityDescription), activityId,
      description: activityDescription.nullable().describe("New description, or null to remove it."),
    }).describe("A changed description reopens a completed executable activity as pending."),
    z.strictObject({
      type: z.literal(ActivityChangeType.ReorderActivities), activityIds: z.array(activityId).min(1),
      parentActivityId: activityId.optional().describe("Reorder only this parent's children. Omit to reorder roots."),
    }),
  ])).min(1).max(MAX_CHANGES_PER_UPDATE);
}

/** Ordered update contract with optimistic revision control. */
export const updateInput = z.strictObject({
  planId: planId.optional(),
  expectedSelectionRevision: selectionRevision.optional().describe("Required when resolving the active plan without planId."),
  expectedRevision: revision,
  operationId,
  changes: changes(newActivityDetails),
});

/** Input for displaying the active or explicitly selected plan in the panel. */
export const panelInput = z.strictObject({ planId: planId.optional() });

/** History cursor bound to a specific plan. */
const historyCursor = z.strictObject({ planId, afterRevision: revision });
/** Paginated history input. */
export const historyInput = z.strictObject({
  planId: planId.optional(),
  cursor: historyCursor.optional(),
  limit: z.int().min(1).max(MAX_PAGE_SIZE).optional(),
});

/** Public shape of operations already committed to history. */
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

/** Historical snapshot and optional cursor for the next page. */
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

/** Full activity schema, including server-derived fields. */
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

/** Plan source of truth shared by storage, server, and panel. */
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

/** Discriminated results for an MCP read. */
export const readOutput = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("snapshot"), plan: planSchema }),
  z.strictObject({ status: z.literal("unchanged"), planId, revision }),
  z.strictObject({ status: z.literal("unbound") }),
  z.strictObject({ status: z.literal("no_active") }),
]);

/** Navigation fields that do not load full snapshots. */
const navigationPlan = z.strictObject({ planId, title, description: planDescription.optional(), active: z.boolean() });
/** Navigation catalog with the selection revision that produced it. */
export const navigationSchema = z.strictObject({
  selectionRevision,
  plans: z.array(navigationPlan),
});
/** Read response with an optional catalog for the panel selector. */
export const lookupOutput = z.strictObject({
  result: readOutput,
  selectionRevision: selectionRevision.optional(),
  navigation: navigationSchema.optional(),
});
/** Panel openings can carry their own signed reference when the host omits private metadata. */
export const panelOutput = lookupOutput.extend({
  refreshReference: panelReadGrant.optional(),
  refreshHandle: planId.optional(),
});
/** List cursor invalidated when the selection revision changes. */
const listCursor = z.strictObject({ planId, selectionRevision });
/** Plan pagination input. */
export const listInput = z.strictObject({ cursor: listCursor.optional(), limit: z.int().min(1).max(MAX_PAGE_SIZE).optional() });
/** Conversation plan summaries and navigation cursor. */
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
/** Idempotent input for selecting an existing plan. */
export const activateInput = z.strictObject({ planId, operationId, ...switchOptions });
/** Activation result and selection revision. */
export const activateOutput = z.strictObject({ planId, selectionRevision, changed: z.boolean() });

/** Complete snapshot inferred from the plan Zod schema. */
export type Plan = z.infer<typeof planSchema>;
/** Creation input inferred from its Zod schema. */
export type CreateInput = z.infer<typeof createInput>;
/** Update input inferred from its Zod schema. */
export type UpdateInput = z.infer<typeof updateInput>;
/** Read-result union inferred from the schema. */
export type ReadOutput = z.infer<typeof readOutput>;
/** History input inferred from its schema. */
export type HistoryInput = z.infer<typeof historyInput>;
/** History output inferred from its schema. */
export type HistoryOutput = z.infer<typeof historyOutput>;
/** List input inferred from its schema. */
export type ListInput = z.infer<typeof listInput>;
/** List output inferred from its schema. */
export type ListOutput = z.infer<typeof listOutput>;
/** Activation input inferred from its schema. */
export type ActivateInput = z.infer<typeof activateInput>;
/** Activation result inferred from its schema. */
export type ActivateOutput = z.infer<typeof activateOutput>;
/** Read response with navigation data inferred from its schema. */
export type LookupOutput = z.infer<typeof lookupOutput>;

/**
 * Counts progress at the supplied level, excluding cancelled activities from the total.
 * @param activities Activities to count; they are read without modification.
 * @returns Total, completed count, and percentage rounded to one decimal place.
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
