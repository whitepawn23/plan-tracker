/**
 * Pruebas unitarias de reglas puras de actividades: orden, conversiones
 * jerárquicas, transiciones y progreso derivado.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { deriveParent } from "../../../src/domain/activity-hierarchy.js";
import { applyActivityChanges } from "../../../src/domain/activity-updates.js";
import { PlanError } from "../../../src/domain/plan-error.js";
import type { Plan, UpdateInput } from "../../../src/domain/contracts.js";

/** Crea una raíz sintética mínima; no modela identidad ni persistencia. */
function root(activityId: string, title: string, position: number, status: Plan["activities"][number]["status"] = "pending"):
  Plan["activities"][number] {
  return { activityId, title, description: `${title} scope`, position, status };
}

test("aplica cambios por orden, deriva jerarquía/progreso y deja intacto el snapshot de entrada", () => {
  const firstId = "00000000-0000-4000-8000-000000000001";
  const secondId = "00000000-0000-4000-8000-000000000002";
  const previous = [root(firstId, "Primera", 1), root(secondId, "Segunda", 2)];
  const changes: UpdateInput["changes"] = [
    { type: "add_activity", title: "Hija", description: "Alcance de hija", parentActivityId: firstId },
    { type: "set_status", activityId: secondId, status: "deferred", deferredReason: "En espera" },
    { type: "reorder_activities", activityIds: [secondId, firstId] },
  ];

  const result = applyActivityChanges(previous, changes, new Set());

  assert.deepEqual(result.activities.map(({ activityId }) => activityId).slice(0, 2), [secondId, firstId]);
  const child = result.activities[2];
  assert.equal(child.parentActivityId, firstId);
  assert.match(child.activityId, /^[0-9a-f-]{36}$/i);
  assert.equal(result.activities[1].status, "pending");
  assert.deepEqual(result.activities[1].subactivityProgress, { completed: 0, total: 1, percent: 0 });
  assert.equal(result.activities[0].status, "deferred");
  assert.equal(result.activities[0].deferredReason, "En espera");
  assert.deepEqual(result.progress, { completed: 0, total: 2, percent: 0 });
  assert.deepEqual(previous, [root(firstId, "Primera", 1), root(secondId, "Segunda", 2)]);
});

test("rechaza conversión histórica y descarta una copia tras un cambio inválido posterior", () => {
  const activityId = "00000000-0000-4000-8000-000000000003";
  const previous = [root(activityId, "Raíz", 1)];
  const addChild: UpdateInput["changes"][number] = {
    type: "add_activity", title: "Hija", description: "Alcance", parentActivityId: activityId,
  };

  assert.throws(() => applyActivityChanges(previous, [addChild], new Set([activityId])), (error) =>
    error instanceof PlanError && error.code === "invalid_parent_conversion");
  assert.throws(() => applyActivityChanges(previous, [
    { type: "rename_activity", activityId, title: "Renombrada" },
    { type: "set_status", activityId, status: "in_progress" },
    addChild,
  ], new Set()), (error) => error instanceof PlanError && error.code === "invalid_parent_conversion");
  assert.equal(previous[0].title, "Raíz");
  assert.equal(previous[0].status, "pending");
});

test("retira motivos al reanudar y conserva transiciones terminales explícitas", () => {
  const deferredId = "00000000-0000-4000-8000-000000000004";
  const completedId = "00000000-0000-4000-8000-000000000005";
  const previous = [
    { ...root(deferredId, "Aplazada", 1, "deferred"), deferredReason: "Dependencia" },
    root(completedId, "Terminada", 2, "completed"),
  ];
  const changes: UpdateInput["changes"] = [
    { type: "set_status", activityId: deferredId, status: "in_progress" },
    { type: "reopen_activity", activityId: completedId },
  ];

  const result = applyActivityChanges(previous, changes, new Set());

  assert.equal(result.activities[0].status, "in_progress");
  assert.equal(result.activities[0].deferredReason, undefined);
  assert.equal(result.activities[1].status, "pending");
  assert.equal(result.active[0].activityId, deferredId);
  assert.equal(result.progress.completed, 0);
  assert.deepEqual(previous[0].deferredReason, "Dependencia");
  assert.equal(previous[1].status, "completed");
});

test("deriva el estado del padre por prioridad y excluye hijos cancelados", () => {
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
    const result = deriveParent(states.map((status, index) => ({ activityId: randomUUID(), title: "Prueba", status, position: index + 1 })));
    assert.equal(result.status, status, String(states));
    assert.equal(result.subactivityProgress?.percent, percent, String(states));
    assert.deepEqual(result.derivedReason, derivedReason, String(states));
  }
});
