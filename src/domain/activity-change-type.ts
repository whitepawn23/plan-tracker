/** Stable discriminators for activity operations. */
export const ActivityChangeType = {
  /** Changes the status of a leaf activity. */
  SetStatus: "set_status",
  /** Reopens a terminal activity. */
  ReopenActivity: "reopen_activity",
  /** Adds a root activity or subactivity. */
  AddActivity: "add_activity",
  /** Changes an activity title. */
  RenameActivity: "rename_activity",
  /** Changes or removes an activity description. */
  SetActivityDescription: "set_activity_description",
  /** Changes the order of an activity group. */
  ReorderActivities: "reorder_activities",
} as const;

/** Union of serialized discriminators accepted by the contracts. */
export type ActivityChangeTypeValue = typeof ActivityChangeType[keyof typeof ActivityChangeType];
