/**
 * Unit tests for pure activity rules: ordering, hierarchy conversion,
 * status transitions, derived progress, and preservation of Unicode content.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { deriveParent } from "../../../src/domain/activity-hierarchy.js";
import { applyActivityChanges } from "../../../src/domain/activity-updates.js";
import { PlanError } from "../../../src/domain/plan-error.js";
import type { Plan, UpdateInput } from "../../../src/domain/contracts.js";

/** Creates a minimal synthetic root; it does not model identity or persistence. */
function root(activityId: string, title: string, position: number, status: Plan["activities"][number]["status"] = "pending"):
  Plan["activities"][number] {
  return { activityId, title, description: `${title} scope`, position, status };
}

test("applies ordered changes, derives hierarchy/progress, and preserves the input snapshot", () => {
  const firstId = "00000000-0000-4000-8000-000000000001";
  const secondId = "00000000-0000-4000-8000-000000000002";
  const previous = [root(firstId, "First", 1), root(secondId, "Second", 2)];
  const changes: UpdateInput["changes"] = [
    { type: "add_activity", title: "Child", description: "Child scope", parentActivityId: firstId },
    { type: "set_status", activityId: secondId, status: "deferred", deferredReason: "Waiting" },
    { type: "reorder_activities", activityIds: [secondId, firstId] },
  ];

  const result = applyActivityChanges(previous, changes);

  assert.deepEqual(result.activities.map(({ activityId }) => activityId).slice(0, 2), [secondId, firstId]);
  const child = result.activities[2];
  assert.equal(child.parentActivityId, firstId);
  assert.match(child.activityId, /^[0-9a-f-]{36}$/i);
  assert.equal(result.activities[1].status, "pending");
  assert.deepEqual(result.activities[1].subactivityProgress, { completed: 0, total: 1, percent: 0 });
  assert.equal(result.activities[0].status, "deferred");
  assert.equal(result.activities[0].deferredReason, "Waiting");
  assert.deepEqual(result.progress, { completed: 0, total: 2, percent: 0 });
  assert.deepEqual(previous, [root(firstId, "First", 1), root(secondId, "Second", 2)]);
});

test("converts a root in any state and drops executable reasons from the derived parent", () => {
  const activityId = "00000000-0000-4000-8000-000000000003";
  for (const status of ["pending", "in_progress", "completed", "cancelled", "blocked", "deferred"] as const) {
    const source = {
      ...root(activityId, "Root", 1, status),
      ...(status === "blocked" && { blockedReason: "Blocker" }),
      ...(status === "deferred" && { deferredReason: "Deferral" }),
    };
    const result = applyActivityChanges([source], [
      { type: "add_activity", title: "Child", description: "Scope", parentActivityId: activityId },
    ]);
    assert.equal(result.activities[0].status, "pending", status);
    assert.equal(result.activities[0].blockedReason, undefined);
    assert.equal(result.activities[0].deferredReason, undefined);
    assert.equal(result.activities[1].status, "pending");
    assert.deepEqual(result.active, []);
    assert.equal(source.status, status);
  }
});

test("discards a copy after a later invalid change", () => {
  const activityId = "00000000-0000-4000-8000-000000000003";
  const previous = [root(activityId, "Root", 1)];
  const addChild: UpdateInput["changes"][number] = {
    type: "add_activity", title: "Child", description: "Scope", parentActivityId: activityId,
  };

  assert.throws(() => applyActivityChanges(previous, [
    { type: "rename_activity", activityId, title: "Renamed" },
    addChild,
    { type: "set_status", activityId, status: "in_progress" },
  ]), (error) => error instanceof PlanError && error.code === "derived_status");
  assert.equal(previous[0].title, "Root");
  assert.equal(previous[0].status, "pending");
});

test("reopens completed executable work only when its details actually change", () => {
  const activityId = randomUUID();
  const finished = root(activityId, "Finished", 1, "completed");
  const unchanged = applyActivityChanges([finished], [
    { type: "rename_activity", activityId, title: finished.title },
    { type: "set_activity_description", activityId, description: finished.description! },
  ]);
  assert.equal(unchanged.activities[0].status, "completed");
  const changed = applyActivityChanges([finished], [
    { type: "set_activity_description", activityId, description: null },
  ]);
  assert.equal(changed.activities[0].status, "pending");
  assert.equal(changed.activities[0].description, undefined);
  assert.equal(changed.progress.percent, 0);
  assert.equal(finished.status, "completed");
});

test("clears reasons on resume and preserves explicit terminal transitions", () => {
  const deferredId = "00000000-0000-4000-8000-000000000004";
  const completedId = "00000000-0000-4000-8000-000000000005";
  const previous = [
    { ...root(deferredId, "Deferred", 1, "deferred"), deferredReason: "Dependency" },
    root(completedId, "Finished", 2, "completed"),
  ];
  const changes: UpdateInput["changes"] = [
    { type: "set_status", activityId: deferredId, status: "in_progress" },
    { type: "reopen_activity", activityId: completedId },
  ];

  const result = applyActivityChanges(previous, changes);

  assert.equal(result.activities[0].status, "in_progress");
  assert.equal(result.activities[0].deferredReason, undefined);
  assert.equal(result.activities[1].status, "pending");
  assert.equal(result.active[0].activityId, deferredId);
  assert.equal(result.progress.completed, 0);
  assert.deepEqual(previous[0].deferredReason, "Dependency");
  assert.equal(previous[1].status, "completed");
});

test("derives parent status by priority and excludes cancelled children", () => {
  const cases: [Plan["activities"][number]["status"][], string, number, { blocked: number; deferred: number }?][] = [
    [["cancelled", "cancelled"], "cancelled", 0],
    [["completed", "cancelled"], "completed", 100],
    [["in_progress", "pending", "blocked", "deferred"], "in_progress", 0],
    [["pending", "completed", "blocked", "deferred", "cancelled"], "pending", 25],
    [["deferred", "completed", "cancelled"], "deferred", 50, { blocked: 0, deferred: 1 }],
    [["blocked", "completed", "cancelled"], "blocked", 50, { blocked: 1, deferred: 0 }],
    [["deferred", "blocked", "completed"], "blocked", 33.3, { blocked: 1, deferred: 1 }],
  ];
  for (const [states, status, percent, derivedReason] of cases) {
    const result = deriveParent(states.map((status, index) => ({ activityId: randomUUID(), title: "Test", status, position: index + 1 })));
    assert.equal(result.status, status, String(states));
    assert.equal(result.subactivityProgress?.percent, percent, String(states));
    assert.deepEqual(result.derivedReason, derivedReason, String(states));
  }
});

test("preserves multilingual plan content without translation or normalization", () => {
  const activityId = "00000000-0000-4000-8000-000000000006";
  const title = "Revisar sincronización";
  const description = "检查计划内容。";
  const blockedReason = "依存関係の確認待ち";
  const previous = [{ ...root(activityId, title, 1), description }];
  const changes: UpdateInput["changes"] = [
    { type: "set_status", activityId, status: "blocked", blockedReason },
  ];

  const result = applyActivityChanges(previous, changes);

  assert.equal(result.activities[0].title, title);
  assert.equal(result.activities[0].description, description);
  assert.equal(result.activities[0].blockedReason, blockedReason);
});
