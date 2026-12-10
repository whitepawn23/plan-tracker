/**
 * SQLite integration tests with temporary files, synthetic contexts, and local
 * MCP clients. Covers migrations, history, transactions, idempotency,
 * pagination, contention, and recovery after restart.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createInput, historyOutput, listOutput, lookupOutput, panelOutput, planSchema, readOutput, updateInput, type Plan } from "../../../src/domain/contracts.js";
import { PlanStore } from "../../../src/domain/plan-store.js";
import { startHttpServer } from "../../../src/server/http.js";
import { SqlitePlanPersistence } from "../../../src/storage/sqlite.js";
import { migrations } from "../../../src/storage/migrations.js";

/** Creates a disposable database and registers cleanup even after failures. */
async function databasePath(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "agent-plan-tracker-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, "plans.sqlite");
}

/** Connects a local server and client to a case-isolated database. */
async function start(path: string) {
  const server = await startHttpServer("<html></html>", { dbPath: path, workPort: 0 });
  const client = new Client({ name: "sqlite-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(server.workUrl));
  return {
    async call(name: string, args: Record<string, unknown>, session = "synthetic-conversation") {
      const result = await client.callTool({
        name, arguments: args, _meta: { "openai/session": session },
      });
      return { ...result, structuredContent: result.structuredContent as Record<string, unknown> | undefined };
    },
    async close() {
      await client.close();
      await server.close();
    },
  };
}

/** Synthetic creation request reused by persistence scenarios. */
const creation = {
  operationId: "create-synthetic-plan",
  title: "Test plan",
  description: "Detect discrepancies in the sample catalog.",
  objective: "Verify a synthetic catalog",
  activities: [{ title: "Inspect", description: "Find missing fields in synthetic records." }],
};

test("isolates Codex threads and historical Work contexts on a shared database across restart", async (t) => {
  const path = await databasePath(t);
  const threadId = "same-repository-thread-a";
  const workMeta = { "openai/session": threadId };
  const threadA = { threadId, sessionId: "diagnostic-a" };
  const threadB = { threadId: "same-repository-thread-b", sessionId: "diagnostic-a" };
  const historical = await start(path);
  const legacy = await historical.call("plan_create", creation, threadId).finally(() => historical.close());
  const workPlan = planSchema.parse(legacy.structuredContent?.plan);
  const persisted = () => {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      return {
        secret: String(db.prepare("SELECT value FROM tracker_config WHERE key = 'context_hmac'").get()?.value),
        contexts: db.prepare("SELECT context_key FROM plans ORDER BY context_key").all().map((row) => row.context_key),
        version: db.prepare("PRAGMA user_version").get()?.user_version,
      };
    } finally { db.close(); }
  };
  const before = persisted();
  const secret = Buffer.from(before.secret, "hex");
  const digest = (value: string) => createHmac("sha256", secret).update(value).digest("hex");
  assert.deepEqual(before.contexts, [digest(threadId)]);

  /** Starts a Work-only or Work/Codex variant using the same disposable database. */
  async function open(pilot: boolean) {
    const server = await startHttpServer("<html></html>", { dbPath: path, workPort: 0, codexPort: pilot ? 0 : undefined });
    const clients: Client[] = [];
    return {
      ...server,
      async connect(route: string) {
        const client = new Client({ name: "coexistence-test", version: "1.0.0" });
        clients.push(client);
        const address = route === "/mcp" ? server.workUrl : server.codexUrl;
        assert.ok(address);
        await client.connect(new StreamableHTTPClientTransport(address));
        return client;
      },
      async close() {
        await Promise.all(clients.map((client) => client.close()));
        await server.close();
      },
    };
  }

  const instance = await open(true);
  let codexPlan: Plan;
  const call = async (client: Client, name: string, args = {}, meta?: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args, _meta: meta });
    return { ...result, structuredContent: result.structuredContent as Record<string, unknown> | undefined };
  };
  const get = async (client: Client, meta: Record<string, unknown>) =>
    lookupOutput.parse((await call(client, "plan_get", {}, meta)).structuredContent).result;
  try {
    const work = await instance.connect("/mcp");
    const codex = await instance.connect("/codex/mcp");
    const second = await instance.connect("/codex/mcp");
    assert.deepEqual((await codex.listTools()).tools, (await work.listTools()).tools);
    assert.ok(instance.codexUrl);
    assert.notEqual(instance.workUrl.port, instance.codexUrl.port);
    assert.equal((await fetch(new URL("/codex/mcp", instance.workUrl))).status, 404);
    assert.equal((await fetch(new URL("/mcp", instance.codexUrl))).status, 404);
    assert.equal((await fetch(instance.codexUrl, { headers: { Origin: "https://untrusted.invalid" } })).status, 403);
    for (const [meta, code] of [
      [undefined, "context_required"], [{ sessionId: threadId }, "context_required"],
      ...[null, 1, [], "", "  ", "a".repeat(1025), "\ud800"].map((value) => [{ threadId: value }, "context_invalid"] as const),
      [{ ...threadA, ...workMeta }, "context_invalid"],
    ] as const) {
      for (const tool of ["plan_get", "plan_panel", "plan_create"]) {
        const result = await call(codex, tool, tool === "plan_create" ? creation : {}, meta);
        assert.equal(result.isError, true);
        assert.equal(result.structuredContent?.code, code);
      }
    }
    const payload = { ...creation, operationId: "codex-create-a" };
    const created = await call(codex, "plan_create", payload, threadA);
    codexPlan = planSchema.parse(created.structuredContent?.plan);
    assert.deepEqual((await call(codex, "plan_create", payload, threadA)).structuredContent, created.structuredContent);
    assert.deepEqual(await get(second, threadB), { status: "unbound" });
    assert.deepEqual(await get(work, workMeta), { status: "snapshot", plan: workPlan });
    assert.deepEqual(await get(second, { ...threadA, sessionId: "reconnected" }), { status: "snapshot", plan: codexPlan });
    const other = planSchema.parse((await call(second, "plan_create", { ...creation, operationId: "codex-create-b" }, threadB)).structuredContent?.plan);
    assert.deepEqual(await get(second, threadB), { status: "snapshot", plan: other });
    for (const plan of [workPlan, other]) {
      const { planId } = plan;
      for (const [tool, args] of [
        ["plan_get", { planId }], ["plan_panel", { planId }], ["plan_history", { planId }],
        ["plan_activate", { planId, expectedSelectionRevision: 1, operationId: "foreign-activation" }],
        ["plan_update", { planId, expectedRevision: 1, operationId: "foreign-update", changes: [
          { type: "set_status", activityId: plan.activities[0].activityId, status: "in_progress" },
        ] }],
      ] as const) {
        assert.equal((await call(codex, tool, args, threadA)).structuredContent?.code, "plan_not_found");
      }
      assert.equal((await call(codex, "plan_get", { planId, view: "panel", manualReference: true }, threadA)).structuredContent?.code,
        "manual_reference_unsupported");
    }
    assert.equal((await call(work, "plan_get", { planId: codexPlan.planId }, workMeta)).structuredContent?.code, "plan_not_found");
    assert.equal((await call(work, "plan_get", { planId: codexPlan.planId, view: "panel", manualReference: true })).structuredContent?.code,
      "plan_not_found");
    for (const [client, meta, plan] of [[work, workMeta, workPlan], [codex, threadA, codexPlan], [second, threadB, other]] as const) {
      assert.deepEqual(listOutput.parse((await call(client, "plan_list", {}, meta)).structuredContent).plans.map((entry) => entry.planId), [plan.planId]);
      assert.equal(historyOutput.parse((await call(client, "plan_history", {}, meta)).structuredContent).entries.length, 1);
    }
    const mutation = {
      planId: codexPlan.planId, expectedRevision: 1, operationId: "codex-progress",
      changes: [{ type: "set_status", activityId: codexPlan.activities[0].activityId, status: "in_progress" }],
    };
    const updated = await call(codex, "plan_update", mutation, threadA);
    codexPlan = planSchema.parse(updated.structuredContent?.plan);
    assert.equal(codexPlan.revision, 2);
    assert.deepEqual((await call(second, "plan_update", mutation, threadA)).structuredContent, updated.structuredContent);
    assert.equal((await call(codex, "plan_update", { ...mutation, operationId: "stale-codex-progress" }, threadA)).structuredContent?.code,
      "revision_conflict");
    assert.deepEqual(await get(work, workMeta), { status: "snapshot", plan: workPlan });
    assert.deepEqual(await get(second, threadB), { status: "snapshot", plan: other });
    const workMutation = {
      ...mutation, planId: workPlan.planId, operationId: "work-progress",
      changes: [{ type: "set_status", activityId: workPlan.activities[0].activityId, status: "in_progress" }],
    };
    const [workWrite, codexReplay] = await Promise.all([
      call(work, "plan_update", workMutation, workMeta),
      call(codex, "plan_update", mutation, threadA),
    ]);
    assert.equal(planSchema.parse(workWrite.structuredContent?.plan).revision, 2);
    assert.deepEqual(codexReplay.structuredContent, updated.structuredContent);
  } finally { await instance.close(); }

  assert.deepEqual(persisted(), { secret: before.secret, version: 2, contexts: [
    digest(threadId), `codex:v1:${digest(`codex:v1\0${threadId}`)}`, `codex:v1:${digest(`codex:v1\0${threadB.threadId}`)}`,
  ].sort() });
  const restarted = await open(true);
  try {
    const codex = await restarted.connect("/codex/mcp");
    assert.deepEqual(await get(codex, threadA), { status: "snapshot", plan: codexPlan });
    const history = historyOutput.parse((await call(codex, "plan_history", {}, threadA)).structuredContent);
    assert.deepEqual(history.entries.map(({ revision }) => revision), [1, 2]);
  } finally { await restarted.close(); }
  const workOnly = await open(false);
  try {
    assert.equal(workOnly.codexUrl, undefined);
    assert.equal((await fetch(new URL("/codex/mcp", workOnly.workUrl))).status, 404);
  } finally { await workOnly.close(); }
});

test("migrates v1 associations to active plans and preserves historical rows across restart", async (t) => {
  const path = await databasePath(t);
  const raw = new DatabaseSync(path);
  const context = "fixture-context-key";
  const secret = "42".repeat(32);
  const now = new Date().toISOString();
  const plan = planSchema.parse({
    planId: randomUUID(), title: "Historical", objective: "Validate a synthetic migration.",
    activities: [{ activityId: randomUUID(), position: 1, title: "Historical activity", status: "pending" }],
    createdAt: now, updatedAt: now, revision: 1, progressPercent: 0, currentActivityId: null,
  });
  const signature = JSON.stringify(["create", context, {
    title: plan.title, objective: plan.objective, activities: [{ title: plan.activities[0].title }],
  }]);
  try {
    raw.exec(migrations[0].sql);
    raw.exec("PRAGMA user_version = 1");
    raw.prepare("INSERT INTO tracker_config VALUES ('context_hmac', ?)").run(secret);
    raw.prepare("INSERT INTO plans VALUES (?, ?)").run(plan.planId, context);
    raw.prepare("INSERT INTO plan_revisions VALUES (?, 1, 'legacy-create', ?, ?)").run(plan.planId, signature, JSON.stringify(plan));
  } finally { raw.close(); }

  const persistence = new SqlitePlanPersistence(path);
  const store = new PlanStore(persistence);
  try {
    assert.equal(persistence.contextKey.toString("hex"), secret);
    assert.deepEqual(store.lookup(undefined, context), { result: { status: "snapshot", plan }, selectionRevision: 0 });
    assert.equal(store.history({}, context).entries.length, 1);
    const added = store.create({ ...creation, expectedSelectionRevision: 0, replaceUnfinished: true }, context);
    assert.equal(added.plan.revision, 1);
    assert.deepEqual(store.read(plan.planId, context), { status: "snapshot", plan });
  } finally { persistence.close(); }
  const migrated = new DatabaseSync(path, { readOnly: true });
  try {
    assert.deepEqual(migrated.prepare("PRAGMA foreign_key_check").all(), []);
    assert.equal(migrated.prepare("SELECT count(*) AS n FROM plans WHERE active = 1").get()?.n, 1);
    assert.equal(migrated.prepare("SELECT count(*) AS n FROM plan_selections").get()?.n, 1);
    const historical = migrated.prepare("SELECT snapshot, operation FROM plan_revisions WHERE operation_id = 'legacy-create'").get();
    assert.equal(historical?.snapshot, JSON.stringify(plan));
    assert.equal(historical?.operation, signature);
  } finally { migrated.close(); }
  const reopened = new SqlitePlanPersistence(path);
  try {
    const recovered = new PlanStore(reopened);
    const [current, legacy] = recovered.list({}, context).plans;
    assert.equal(current.description, creation.description);
    assert.equal(Object.hasOwn(legacy, "description"), false);
    const lookup = recovered.lookup(undefined, context, undefined, true);
    assert.deepEqual(lookup.navigation?.plans.map(({ description }) => description), [creation.description, undefined]);
    assert.equal(lookup.result.status === "snapshot" && lookup.result.plan.description, creation.description);
    const historical = recovered.history({ planId: plan.planId }, context).entries[0];
    assert.equal(historical.operationId, "legacy-create");
    assert.equal(Object.hasOwn(historical.operation, "description"), false);
    const created = recovered.history({}, context).entries[0].operation;
    assert.equal(created.type === "create" && created.description, creation.description);
    assert.equal(reopened.selectionRevision(context), 1);
  } finally { reopened.close(); }
});

test("requires new descriptions, reads legacy descriptions and records edits without altering activity identity", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "agent-plan-tracker-"));
  const path = join(dir, "plans.sqlite");
  let server = await start(path);
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });

  const tooLong = "x".repeat(1001);
  const initialDescription = "Review the synthetic record scope.";
  assert.equal((await server.call("plan_create", {
    ...creation, activities: [{ title: "Invalid", description: tooLong }],
  })).isError, true);
  for (const description of [undefined, " "]) {
    assert.equal((await server.call("plan_create", {
      ...creation, activities: [{ title: "Invalid", description }],
    })).isError, true);
  }
  await server.close();
  const persistence = new SqlitePlanPersistence(path);
  const legacyActivities = [{ title: "First", description: initialDescription }, { title: "Second" }];
  const now = new Date().toISOString();
  const legacyPlan = planSchema.parse({
    title: creation.title, objective: creation.objective,
    planId: randomUUID(), revision: 1, createdAt: now, updatedAt: now, progressPercent: 0, currentActivityId: null,
    activities: legacyActivities.map((activity, index) => ({
      ...activity, activityId: randomUUID(), position: index + 1, status: "pending",
    })),
  });
  const context = createHmac("sha256", persistence.contextKey).update("synthetic-conversation").digest("hex");
  persistence.transaction(() => {
    const signature = JSON.stringify(["create", context, {
      title: creation.title, objective: creation.objective, activities: legacyActivities,
    }]);
    persistence.insertPlan(legacyPlan.planId, context);
    persistence.appendRevision(creation.operationId, { plan: legacyPlan, signature });
    persistence.selectPlan(context, undefined, creation.operationId, {
      planId: legacyPlan.planId, signature, selectionRevision: 1, changed: true,
    });
  });
  persistence.close();
  server = await start(path);
  const initial = legacyPlan;
  const { planId } = initial;
  const [first, second] = initial.activities;
  assert.equal(first.description, initialDescription);
  assert.equal(second.description, undefined);

  const update = (expectedRevision: number, changes: object[]) => ({
    planId, expectedRevision, changes, operationId: randomUUID(),
  });
  const describe = (activityId: string, description: string | null) => ({
    type: "set_activity_description", activityId, description,
  });
  const add = { type: "add_activity", title: "Third", description: "x".repeat(1000) };
  const addRequest = update(1, [add, { type: "set_status", activityId: first.activityId, status: "in_progress" }]);
  for (const description of [undefined, " ", tooLong]) {
    assert.equal((await server.call("plan_update", update(1, [{ ...add, description }]))).isError, true);
  }
  const grown = planSchema.parse((await server.call("plan_update", addRequest)).structuredContent?.plan);
  assert.deepEqual(grown.activities[2], { title: add.title, description: add.description,
    activityId: grown.activities[2].activityId, position: 3, status: "pending",
  });
  assert.equal((await server.call("plan_update", update(2, [describe(first.activityId, tooLong)]))).isError, true);
  const changed = update(2, [describe(first.activityId, "Revised scope."), describe(second.activityId, "New scope.")]);
  const described = planSchema.parse((await server.call("plan_update", changed)).structuredContent?.plan);
  assert.deepEqual(described.activities[0], { ...grown.activities[0], description: "Revised scope." });
  assert.deepEqual(described.activities[1], { ...grown.activities[1], description: "New scope." });
  const rejected = update(3, [describe(first.activityId, null), describe(randomUUID(), "Missing activity.")]);
  assert.equal((await server.call("plan_update", rejected)).structuredContent?.code, "activity_not_found");
  assert.deepEqual((await server.call("plan_get", { planId })).structuredContent?.result, { status: "snapshot", plan: described });
  const remove = update(3, [describe(first.activityId, null)]);
  const final = planSchema.parse((await server.call("plan_update", remove)).structuredContent?.plan);
  const { description: _, ...firstWithoutDescription } = described.activities[0];
  assert.deepEqual(final.activities[0], firstWithoutDescription);
  assert.equal(final.activities[0].description, undefined);

  await server.close();
  server = await start(path);
  assert.deepEqual((await server.call("plan_get", { planId })).structuredContent?.result, { status: "snapshot", plan: final });
  assert.deepEqual((await server.call("plan_update", remove)).structuredContent, { plan: final });
  assert.deepEqual((await server.call("plan_update", addRequest)).structuredContent, { plan: grown });
  const history = historyOutput.parse((await server.call("plan_history", { planId })).structuredContent);
  assert.deepEqual(history.entries.map(({ revision }) => revision), [1, 2, 3, 4]);
  const [created, added, edited, removed] = history.entries.map(({ operation }) => operation);
  assert.equal(created.type, "create");
  assert.equal(created.activities[0].description, initialDescription);
  assert.equal(created.activities[1].description, undefined);
  assert.deepEqual(added, { type: "update", changes: addRequest.changes });
  assert.deepEqual(edited, { type: "update", changes: changed.changes });
  assert.deepEqual(removed, { type: "update", changes: remove.changes });
});

test("defers, resumes and persists activities atomically with their reasons", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "agent-plan-tracker-"));
  const path = join(dir, "plans.sqlite");
  let server = await start(path);
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const plan = planSchema.parse((await server.call("plan_create", {
    ...creation,
    activities: ["First", "Second", "Third", "Fourth"].map((title) => ({
      title, description: "Compare the records in this synthetic batch.",
    })),
  })).structuredContent?.plan);
  const [first, second, third, fourth] = plan.activities.map(({ activityId }) => activityId);
  const mutation = (expectedRevision: number, ...changes: object[]) => ({
    planId: plan.planId, expectedRevision, operationId: randomUUID(), changes,
  });
  const status = (activityId: string, status: string, reason = {}) => ({
    type: "set_status", activityId, status, ...reason,
  });
  const postpone = { deferredReason: "Deferred until the next synthetic review." };
  const apply = async (request: ReturnType<typeof mutation>) =>
    planSchema.parse((await server.call("plan_update", request)).structuredContent?.plan);
  const reject = async (request: ReturnType<typeof mutation>, code: string) =>
    assert.equal((await server.call("plan_update", request)).structuredContent?.code, code);
  await reject(mutation(1, status(first, "deferred")), "invalid_deferral");
  assert.equal((await server.call("plan_update", mutation(1, status(first, "deferred", { deferredReason: " " })))).isError, true);
  await reject(mutation(1, status(first, "pending", postpone)), "invalid_deferral");
  await reject(mutation(1, status(first, "deferred", { ...postpone, blockedReason: "Otro motivo." })), "invalid_blocker");
  const deferredPending = mutation(1, status(first, "deferred", postpone),
    status(second, "in_progress"), status(third, "blocked", { blockedReason: "A record is missing." }), status(fourth, "completed"));
  const partial = await apply(deferredPending);
  assert.equal(partial.progressPercent, 25);
  assert.equal(partial.currentActivityId, second);
  assert.deepEqual(await apply(deferredPending), partial);
  await reject(mutation(2, status(first, "completed")), "invalid_transition");
  await reject(mutation(2, status(second, "deferred", postpone), status(fourth, "deferred", postpone)), "invalid_transition");
  assert.deepEqual((await server.call("plan_get", {})).structuredContent?.result, { status: "snapshot", plan: partial });

  const handoff = mutation(2, status(second, "deferred", postpone), status(third, "deferred", postpone),
    status(first, "in_progress"));
  const switched = await apply(handoff);
  assert.equal(switched.currentActivityId, first);
  assert.equal(switched.activities[0].deferredReason, undefined);
  assert.equal(switched.activities[2].blockedReason, undefined);
  assert.equal(switched.activities[2].deferredReason, postpone.deferredReason);
  await reject(mutation(2, status(third, "pending")), "revision_conflict");
  const resumed = await apply(mutation(3, status(second, "in_progress"), status(third, "in_progress"),
    status(first, "completed")));
  assert.equal(resumed.activities[2].deferredReason, undefined);
  assert.equal(resumed.progressPercent, 50);
  assert.deepEqual(resumed.activities.map(({ status }) => status), ["completed", "in_progress", "in_progress", "completed"]);
  assert.equal(resumed.currentActivityId, second);
  await server.close();
  server = await start(path);
  assert.deepEqual((await server.call("plan_get", {})).structuredContent?.result, { status: "snapshot", plan: resumed });
  assert.deepEqual(await apply(handoff), switched);
  const history = historyOutput.parse((await server.call("plan_history", { planId: plan.planId })).structuredContent);
  assert.deepEqual(history.entries.map(({ revision }) => revision), [1, 2, 3, 4]);
  assert.deepEqual(history.entries[1].operation, { type: "update", changes: deferredPending.changes });
  assert.deepEqual(history.entries[2].operation, { type: "update", changes: handoff.changes });
});

test("recovers the existing conversation and operation history after server restart", async (t) => {
  const path = await databasePath(t);
  const initial = await start(path);
  let plan;
  let mutation;
  let updated;
  let opening;
  try {
    const created = await initial.call("plan_create", creation);
    plan = planSchema.parse(created.structuredContent?.plan);
    mutation = {
      planId: plan.planId, expectedRevision: 1, operationId: "start-activity",
      changes: [{ type: "set_status", activityId: plan.activities[0].activityId, status: "in_progress" }],
    };
    updated = planSchema.parse((await initial.call("plan_update", mutation)).structuredContent?.plan);
    assert.equal(updated.revision, 2);
    opening = panelOutput.parse((await initial.call("plan_panel", {})).structuredContent);
    assert.ok(opening.refreshReference);
  } finally {
    await initial.close();
  }

  const resumed = await start(path);
  try {
    const recovered = lookupOutput.parse((await resumed.call("plan_get", { view: "panel",
      navigationReference: { planId: plan.planId, grant: opening.refreshReference },
    }, "another-conversation")).structuredContent);
    assert.deepEqual(recovered.result, { status: "snapshot", plan: updated });
    assert.deepEqual(recovered.navigation?.plans.map(({ planId }) => planId), [plan.planId]);
    const panel = await resumed.call("plan_panel", {});
    assert.deepEqual(readOutput.parse(panel.structuredContent?.result), { status: "snapshot", plan: updated });
    assert.deepEqual((await resumed.call("plan_get", {}, "another-conversation")).structuredContent,
      { result: { status: "unbound" }, selectionRevision: 0 });
    assert.deepEqual((await resumed.call("plan_create", creation)).structuredContent, { plan });
    assert.deepEqual((await resumed.call("plan_update", mutation)).structuredContent, { plan: updated });
    assert.equal((await resumed.call("plan_create", { ...creation, title: "Another title" })).structuredContent?.code,
      "operation_conflict");
    const peer = await start(path);
    try {
      const writes = await Promise.all([
        resumed.call("plan_update", { ...mutation, expectedRevision: 2, operationId: "writer-a",
          changes: [{ type: "add_activity", title: "New synthetic activity", description: "Review the sample record." }] }),
        peer.call("plan_update", { ...mutation, expectedRevision: 2, operationId: "writer-b",
          changes: [{ type: "rename_activity", activityId: plan.activities[0].activityId, title: "Reviewed activity" }] }),
      ]);
      assert.equal(writes.filter(({ isError }) => !isError).length, 1);
      assert.deepEqual(writes.find(({ isError }) => isError)?.structuredContent,
        { code: "revision_conflict", revision: 3 });
    } finally {
      await peer.close();
    }
  } finally {
    await resumed.close();
  }

  const db = new DatabaseSync(path);
  try {
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 2);
    const history = db.prepare("SELECT revision, operation, snapshot FROM plan_revisions ORDER BY revision").all();
    assert.deepEqual(history.map(({ revision }) => revision), [1, 2, 3]);
    assert.deepEqual(history.map(({ operation }) => JSON.parse(String(operation))[0]), ["create", "update", "update"]);
    assert.deepEqual(JSON.parse(String(history[1].snapshot)), updated);
    assert.ok(!JSON.stringify(history).includes("synthetic-conversation"));
  } finally {
    db.close();
  }
});

test("rolls back creation and keeps the previous revision when an insert fails", async (t) => {
  const path = await databasePath(t);
  const persistence = new SqlitePlanPersistence(path);
  const db = new DatabaseSync(path);
  try {
    const store = new PlanStore(persistence);
    const failInsert = `CREATE TRIGGER fail_revision BEFORE INSERT ON plan_revisions
      BEGIN SELECT RAISE(ABORT, 'forced revision insert failure'); END;`;
    db.exec(failInsert);
    const input = createInput.parse(creation);
    assert.throws(() => store.create(input, "test-binding"), /forced revision insert failure/);
    assert.equal(db.prepare("SELECT count(*) AS count FROM plans").get()?.count, 0);
    assert.equal(persistence.findOperation(input.operationId), undefined);
    db.exec("DROP TRIGGER fail_revision");
    const { plan } = store.create(input, "test-binding");
    assert.equal(plan.revision, 1);
    const mutation = updateInput.parse({
      planId: plan.planId, expectedRevision: 1, operationId: "failed-update",
      changes: [{ type: "set_status", activityId: plan.activities[0].activityId, status: "completed" }],
    });
    db.exec(failInsert);
    assert.throws(() => store.update(mutation, "test-binding"), /forced revision insert failure/);
    assert.deepEqual(store.read(undefined, "test-binding"), { status: "snapshot", plan });
    assert.equal(persistence.findOperation(mutation.operationId), undefined);
    db.exec("DROP TRIGGER fail_revision");
    assert.equal(store.update(mutation, "test-binding").plan.revision, 2);
  } finally {
    db.close();
    persistence.close();
  }
});

test("invalidates all SQLite access before reporting a rollback failure with an open transaction", (t) => {
  let failure: AggregateError | undefined;
  let checkInvalidation = () => {};
  const persistence = new SqlitePlanPersistence(":memory:", (error) => {
    failure = error;
    checkInvalidation();
  });
  t.after(() => persistence.close());
  const store = new PlanStore(persistence);
  const context = "synthetic";
  const { plan } = store.create(creation, context);
  const db = Reflect.get(persistence, "connection") as DatabaseSync;
  const exec = db.exec;
  const writeError = new Error("Injected before COMMIT");
  const rollbackError = new Error("Injected before ROLLBACK");
  const request = updateInput.parse({ planId: plan.planId, expectedRevision: 1, operationId: "uncommitted",
    changes: [{ type: "rename_activity", activityId: plan.activities[0].activityId, title: "Reviewed" }] });
  checkInvalidation = () => {
    assert.equal(db.isTransaction, true);
    assert.equal(db.prepare("SELECT max(revision) AS revision FROM plan_revisions").get()?.revision, 2);
    for (const operation of [
      () => store.history({ planId: plan.planId }, context),
      () => store.lookup(undefined, context, undefined, true),
      () => store.list({}, context),
      () => store.update(request, context),
      () => persistence.listNavigation(context),
      () => persistence.findOperation(request.operationId),
    ]) assert.throws(operation, (error) => error === failure);
  };
  t.mock.method(db, "exec", (sql: string) => {
    if (sql === "COMMIT") throw writeError;
    if (sql === "ROLLBACK") throw rollbackError;
    return exec.call(db, sql);
  });
  assert.throws(() => store.update(request, context), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error, failure);
    assert.deepEqual(error.errors, [writeError, rollbackError]);
    return true;
  });
  checkInvalidation();
});

test("keeps the existing error behavior when rollback reports a failure after ending the transaction", (t) => {
  const invalidated = t.mock.fn();
  const persistence = new SqlitePlanPersistence(":memory:", invalidated);
  t.after(() => persistence.close());
  const db = Reflect.get(persistence, "connection") as DatabaseSync;
  const exec = db.exec;
  const workError = new Error("Injected work failure");
  const rollbackError = new Error("Injected after ROLLBACK");
  const mock = t.mock.method(db, "exec", (sql: string) => {
    exec.call(db, sql);
    if (sql === "ROLLBACK") throw rollbackError;
  });
  assert.throws(() => persistence.transaction(() => { throw workError; }), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [workError, rollbackError]);
    return true;
  });
  assert.equal(db.isTransaction, false);
  assert.equal(invalidated.mock.callCount(), 0);
  mock.mock.restore();
  const store = new PlanStore(persistence);
  const { plan } = store.create(creation, "synthetic");
  assert.deepEqual(store.lookup(undefined, "synthetic").result, { status: "snapshot", plan });
});

test("closes both MCP entries after an open rollback failure and reconciles exact replays after restart", { timeout: 10000 }, async (t) => {
  const path = await databasePath(t);
  const diagnostics: Record<string, unknown>[] = [];
  let notifyClosing!: () => void;
  const closing = new Promise<void>((resolve) => { notifyClosing = resolve; });
  const options = { dbPath: path, workPort: 0, codexPort: 0, log(line: string) {
    const event = JSON.parse(line);
    diagnostics.push(event);
    if (event.outcome === "storage_rollback_failed") notifyClosing();
  } };
  let server = await startHttpServer("", options);
  const clients: Client[] = [];
  const peer = new DatabaseSync(path);
  /** Opens an additional MCP client to measure contention between endpoints. */
  async function connect() {
    for (const url of [server.workUrl, server.codexUrl!]) {
      const client = new Client({ name: "rollback-test", version: "1.0.0" });
      clients.push(client);
      await client.connect(new StreamableHTTPClientTransport(url));
    }
  }
  /** Closes auxiliary clients before releasing the instance and its database. */
  async function closeClients() {
    await Promise.all(clients.splice(0).map((client) => client.close()));
  }
  const call = (entry: number, name: string, args: Record<string, unknown> = {}) =>
    clients[entry].callTool({ name, arguments: args,
      _meta: entry ? { threadId: "test-rollback" } : { "openai/session": "test-rollback" } })
      .then((result) => ({ ...result, structuredContent: result.structuredContent as Record<string, unknown> | undefined }));
  const history = async (entry: number) =>
    historyOutput.parse((await call(entry, "plan_history")).structuredContent).entries.map(({ revision }) => revision);
  const exec = DatabaseSync.prototype.exec;
  try {
    await connect();
    const plans = await Promise.all([0, 1].map(async (entry) =>
      planSchema.parse((await call(entry, "plan_create", { ...creation, operationId: `create-${entry}` })).structuredContent?.plan)));
    const update = (entry: number, expectedRevision: number, operationId: string) => ({
      planId: plans[entry].planId, expectedRevision, operationId,
      changes: [{ type: "rename_activity", title: operationId, activityId: plans[entry].activities[0].activityId }],
    });
    const committed = update(0, 1, "committed");
    const loseResponse = t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
      exec.call(this, sql);
      if (sql === "COMMIT") throw new Error("Injected after COMMIT");
    });
    assert.equal((await call(0, "plan_update", committed)).isError, true);
    loseResponse.mock.restore();
    assert.deepEqual(await history(0), [1, 2]);

    peer.exec("BEGIN");
    peer.prepare("SELECT count(*) FROM plan_revisions").get();
    let attempts = 0;
    let writer: DatabaseSync | undefined;
    const rejectRollback = t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
      if (sql === "BEGIN IMMEDIATE") { attempts++; writer = this; }
      if (sql === "ROLLBACK" && this === writer) throw Object.assign(new Error("Injected ROLLBACK rejection"), { errcode: 23 });
      return exec.call(this, sql);
    });
    const uncommitted = update(0, 2, "uncommitted");
    const failed = await call(0, "plan_update", uncommitted);
    assert.equal(failed.isError, true);
    assert.match(JSON.stringify(failed.content), /Could not roll back SQLite transaction/);
    await closing;
    rejectRollback.mock.restore();
    assert.equal(attempts, 1);
    assert.deepEqual(diagnostics.filter(({ outcome }) => outcome === "storage_rollback_failed").map(({ causes }) => causes), [[5, 23]]);
    const shutdown = server.close();
    assert.equal(server.close(), shutdown);
    await shutdown;
    assert.ok(writer);
    assert.throws(() => writer!.prepare("SELECT 1"), /database is not open/i);
    for (const entry of [0, 1]) {
      for (const [name, args] of [
        ["plan_history", {}], ["plan_get", { includePlans: true }], ["plan_list", {}],
        ["plan_update", update(entry, entry ? 1 : 2, "after-shutdown")],
      ] as const) await assert.rejects(call(entry, name, args));
    }
    await closeClients();
    peer.exec("ROLLBACK");

    server = await startHttpServer("", options);
    await connect();
    assert.deepEqual(await history(0), [1, 2]);
    assert.deepEqual(await history(1), [1]);
    assert.equal(planSchema.parse((await call(0, "plan_update", committed)).structuredContent?.plan).revision, 2);
    const recovered = await call(0, "plan_update", uncommitted);
    assert.equal(planSchema.parse(recovered.structuredContent?.plan).revision, 3);
    assert.deepEqual((await call(0, "plan_update", uncommitted)).structuredContent, recovered.structuredContent);
    assert.equal((await call(0, "plan_update", { ...uncommitted, changes: committed.changes })).structuredContent?.code, "operation_conflict");
    assert.equal((await call(0, "plan_update", { ...uncommitted, operationId: "stale" })).structuredContent?.code, "revision_conflict");
    assert.deepEqual(await history(0), [1, 2, 3]);
    assert.equal(planSchema.parse((await call(1, "plan_update", update(1, 1, "codex-recovered"))).structuredContent?.plan).revision, 2);
    assert.equal(peer.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    assert.deepEqual(peer.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    try { await closeClients(); }
    finally {
      try { await server.close(); }
      finally { peer.close(); }
    }
  }
});

test("evolves a plan atomically and pages its scoped history across a server restart", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "agent-plan-tracker-"));
  const path = join(dir, "plans.sqlite");
  let server = await start(path);
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const activities = [
    { title: "First", description: "Classify anomalies." },
    { title: "Second", description: "Compare uncertain records." },
  ];
  const initial = planSchema.parse((await server.call("plan_create", {
    ...creation, activities,
  })).structuredContent?.plan);
  const { planId } = initial;
  const [first, second] = initial.activities.map(({ activityId }) => activityId);
  const update = (expectedRevision: number, changes: object[], operationId = randomUUID()) => ({
    planId, expectedRevision, changes, operationId,
  });
  const status = (activityId: string, status: string, blockedReason?: string) => ({
    type: "set_status", activityId, status, ...(blockedReason && { blockedReason }),
  });
  const rename = { type: "rename_activity", activityId: second, title: "Second reviewed" };
  const add = { type: "add_activity", title: "Third", description: "Reconcile the counts." };
  const reorder = (activityIds: string[]) => ({ type: "reorder_activities", activityIds });

  const partial = planSchema.parse((await server.call("plan_update", update(1, [
    status(first, "completed"), status(second, "blocked", "A synthetic record is missing."),
  ]))).structuredContent?.plan);
  assert.equal(partial.progressPercent, 50);
  const addRequest = update(2, [rename, reorder([second, first]), add]);
  const grown = planSchema.parse((await server.call("plan_update", addRequest)).structuredContent?.plan);
  const third = grown.activities[2].activityId;
  assert.equal(grown.planId, planId);
  assert.equal(grown.revision, 3);
  assert.equal(grown.progressPercent, 33.3);
  assert.deepEqual(grown.activities, [
    { ...partial.activities[1], title: rename.title, position: 1 },
    { ...partial.activities[0], position: 2 },
    { activityId: third, title: add.title, description: add.description, status: "pending", position: 3 },
  ]);

  for (const order of [[first, second], [first, second, second], [first, second, randomUUID()]]) {
    const failure = await server.call("plan_update", update(3, [{ ...rename, title: "Rejected change" }, reorder(order)]));
    assert.equal(failure.structuredContent?.code, "invalid_activity_order");
  }
  const prematureOrder = await server.call("plan_update", update(3, [add, reorder([third, second, first])]));
  assert.equal(prematureOrder.structuredContent?.code, "invalid_activity_order");
  const invalidTitle = await server.call("plan_update", update(3, [{ ...rename, title: " " }]));
  assert.equal(invalidTitle.isError, true);
  const unchanged = await server.call("plan_get", { planId });
  assert.deepEqual(unchanged.structuredContent?.result, { status: "snapshot", plan: grown });

  const fourth = planSchema.parse((await server.call("plan_update", update(3, [
    status(second, "in_progress"), reorder([third, first, second]), status(third, "cancelled"),
  ]))).structuredContent?.plan);
  assert.equal(fourth.currentActivityId, second);
  assert.equal(fourth.activities[2].blockedReason, undefined);
  assert.equal(fourth.progressPercent, 50);
  const fifth = planSchema.parse((await server.call("plan_update", update(4, [
    { type: "reopen_activity", activityId: first },
    status(second, "completed"), status(first, "in_progress"),
  ]))).structuredContent?.plan);
  assert.equal(fifth.currentActivityId, first);
  assert.equal((await server.call("plan_update", update(4, [add]))).structuredContent?.code, "revision_conflict");

  await server.close();
  server = await start(path);
  assert.deepEqual((await server.call("plan_panel", {})).structuredContent?.result, { status: "snapshot", plan: fifth });
  assert.deepEqual((await server.call("plan_update", addRequest)).structuredContent, { plan: grown });

  /** Requests a history page and validates its response contract. */
  async function history(args: object) {
    return historyOutput.parse((await server.call("plan_history", { planId, ...args })).structuredContent);
  }
  const page1 = await history({ limit: 2 });
  const page2 = await history({ limit: 2, cursor: page1.nextCursor });
  const page3 = await history({ limit: 2, cursor: page2.nextCursor });
  const entries = [...page1.entries, ...page2.entries, ...page3.entries];
  assert.deepEqual(entries.map(({ revision }) => revision), [1, 2, 3, 4, 5]);
  assert.equal(page3.nextCursor, null);
  assert.deepEqual(entries[0].operation, {
    type: "create", title: initial.title, description: initial.description, objective: initial.objective, activities,
  });
  assert.deepEqual(entries[2].operation, { type: "update", changes: addRequest.changes });
  assert.equal(entries[2].operationId, addRequest.operationId);
  assert.equal(entries[2].updatedAt, grown.updatedAt);
  assert.deepEqual((await history({ cursor: { planId, afterRevision: 5 } })).entries, []);
  const foreign = planSchema.parse((await server.call("plan_create", {
    ...creation, operationId: "other-plan",
  }, "other-conversation")).structuredContent?.plan);
  assert.equal((await server.call("plan_history", { planId, cursor: {
    planId: foreign.planId, afterRevision: 1,
  } })).structuredContent?.code, "invalid_cursor");
  assert.equal((await server.call("plan_history", { planId }, "other-conversation")).structuredContent?.code, "plan_not_found");
  assert.equal((await server.call("plan_history", { planId }, "")).structuredContent?.code, "plan_not_found");
  assert.equal((await server.call("plan_history", { planId, limit: 51 })).isError, true);
});

test("persists hierarchical plans with atomic progress, order and complete revision history", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "agent-plan-tracker-hierarchy-"));
  const path = join(dir, "plans.sqlite");
  let server = await start(path);
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const detail = (title: string) => ({ title, description: "Compare the sample data." });
  const set = (activityId: string, status: string, reasons = {}) => ({ type: "set_status", activityId, status, ...reasons });
  const add = (parentActivityId: string) => ({ type: "add_activity", parentActivityId, ...detail("Added") });
  const read = async (planId: string) => readOutput.parse((await server.call("plan_get", { planId })).structuredContent?.result);
  const create = async (args: Record<string, unknown>, session?: string) =>
    planSchema.parse((await server.call("plan_create", args, session)).structuredContent?.plan);

  const self = randomUUID();
  for (const subactivity of [{ title: "No description" }, { ...detail("Third level"), subactivities: [detail("Invalid")] },
    { ...detail("Referencia circular"), activityId: self, parentActivityId: self },
    { ...detail("Demasiado larga"), description: "x".repeat(1001) }]) {
    assert.equal((await server.call("plan_create", { ...creation, activities: [{ ...detail("Padre"), subactivities: [subactivity] }] })).isError, true);
  }

  const foreign = await create({ ...creation, operationId: randomUUID() }, "other-conversation");
  const earlier = await create({ ...creation, operationId: randomUUID() });
  const args = {
    ...creation, expectedSelectionRevision: 1, replaceUnfinished: true,
    activities: [
      { ...detail("Main stage"), subactivities: Array.from({ length: 4 }, (_, index) => detail("Subactivity " + index)) },
      ...Array.from({ length: 10 }, (_, index) => detail("Activity " + index)),
    ],
  };
  const initial = await create(args);
  assert.deepEqual(await create(args), initial);
  const planId = initial.planId;
  const [parent, a, b, c, d, ...roots] = initial.activities;
  assert.equal(new Set(initial.activities.map(({ activityId }) => activityId)).size, 15);
  assert.deepEqual([a, b, c, d].map(({ parentActivityId, position }) => [parentActivityId, position]),
    [1, 2, 3, 4].map((position) => [parent.activityId, position]));

  const update = (expectedRevision: number, changes: Record<string, unknown>[]) =>
    ({ planId, expectedRevision, changes, operationId: randomUUID() });
  const write = async (request: ReturnType<typeof update>) =>
    planSchema.parse((await server.call("plan_update", request)).structuredContent?.plan);
  const reject = async (expectedRevision: number, changes: Record<string, unknown>[], code: string) =>
    assert.equal((await server.call("plan_update", update(expectedRevision, changes))).structuredContent?.code, code);
  const group = (plan: Plan, id = parent.activityId) => plan.activities.find(({ activityId }) => activityId === id)!;

  await reject(1, [add(a.activityId)], "invalid_parent");
  await reject(1, [add(foreign.activities[0].activityId)], "invalid_parent");
  await reject(1, [{ ...add(parent.activityId), parentActivityId: randomUUID() }], "invalid_parent");
  await reject(1, [set(parent.activityId, "completed")], "derived_status");
  await reject(1, [{ type: "reopen_activity", activityId: parent.activityId }], "derived_status");
  await reject(1, [{ type: "reorder_activities", parentActivityId: parent.activityId,
    activityIds: [a.activityId, b.activityId, c.activityId, roots[0].activityId] }], "invalid_activity_order");
  assert.deepEqual(await read(planId), { status: "snapshot", plan: initial });

  const started = await write(update(1, [set(roots[6].activityId, "in_progress"), set(d.activityId, "in_progress"),
    set(a.activityId, "in_progress")]));
  assert.equal(started.currentActivityId, a.activityId);
  assert.equal(group(started).status, "in_progress");
  assert.deepEqual(started.activities.filter(({ status }) => status === "in_progress").map(({ activityId }) => activityId),
    [parent.activityId, a.activityId, d.activityId, roots[6].activityId]);
  const activate = { planId: earlier.planId, expectedSelectionRevision: 2, replaceUnfinished: true, operationId: randomUUID() };
  assert.equal((await server.call("plan_activate", activate)).structuredContent?.code, "active_activity");
  assert.equal((await server.call("plan_create", { ...args, expectedSelectionRevision: 2, operationId: randomUUID() })).structuredContent?.code, "active_activity");

  const handoff = update(2, [
    ...roots.slice(0, 5).map(({ activityId }) => set(activityId, "completed")),
    ...[a, b, c].map(({ activityId }) => set(activityId, "completed")),
    set(roots[6].activityId, "pending"),
    set(d.activityId, "deferred", { deferredReason: "Wait for the sample batch." }),
  ]);
  const partial = await write(handoff);
  assert.deepEqual(partial.activityProgress, { completed: 5, total: 11, percent: 45.5 });
  assert.deepEqual(group(partial).subactivityProgress, { completed: 3, total: 4, percent: 75 });
  assert.deepEqual(group(partial).derivedReason, { blocked: 0, deferred: 1 });
  assert.equal(group(partial).deferredReason, undefined);
  assert.equal(group(partial, d.activityId).deferredReason, "Wait for the sample batch.");
  assert.deepEqual(await write(handoff), partial);
  await reject(2, [set(d.activityId, "pending")], "revision_conflict");

  const convert = await write(update(3, [
    set(d.activityId, "pending"), add(roots[5].activityId), add(parent.activityId),
    { type: "rename_activity", activityId: d.activityId, title: "Final review" },
    { type: "set_activity_description", activityId: d.activityId, description: "Recount the reviewed records." },
    { type: "reorder_activities", activityIds: [...roots.slice().reverse().map(({ activityId }) => activityId), parent.activityId] },
  ]));
  assert.equal(group(convert).status, "pending");
  assert.equal(group(convert, d.activityId).title, "Final review");
  assert.equal(group(convert, roots[5].activityId).description, roots[5].description);
  const added = convert.activities.filter(({ parentActivityId }) => parentActivityId === parent.activityId).at(-1)!;
  const otherChild = convert.activities.find(({ parentActivityId }) => parentActivityId === roots[5].activityId)!;
  await reject(4, [set(d.activityId, "blocked")], "invalid_blocker");

  const finalRequest = update(4, [
    set(d.activityId, "blocked", { blockedReason: "The sample batch is missing." }),
    set(added.activityId, "cancelled"), set(otherChild.activityId, "cancelled"),
    { type: "reorder_activities", parentActivityId: parent.activityId,
      activityIds: [added, d, c, b, a].map(({ activityId }) => activityId) },
  ]);
  const [written, competing] = await Promise.all([
    server.call("plan_update", finalRequest),
    server.call("plan_update", update(4, finalRequest.changes)),
  ]);
  const winner = written.isError ? competing : written;
  const loser = written.isError ? written : competing;
  assert.equal(loser.structuredContent?.code, "revision_conflict");
  const final = planSchema.parse(winner.structuredContent?.plan);
  assert.deepEqual(group(final).derivedReason, { blocked: 1, deferred: 0 });
  assert.equal(group(final, roots[5].activityId).status, "cancelled");
  assert.deepEqual(final.activityProgress, { completed: 5, total: 10, percent: 50 });
  assert.deepEqual(final.activities.filter(({ parentActivityId }) => parentActivityId === parent.activityId)
    .map(({ activityId, position }) => [activityId, position]),
    [added, d, c, b, a].map(({ activityId }, index) => [activityId, index + 1]));

  await server.close();
  server = await start(path);
  assert.deepEqual(await read(planId), { status: "snapshot", plan: final });
  const listing = listOutput.parse((await server.call("plan_list", {})).structuredContent);
  assert.deepEqual(listing.plans.map(({ active, activityCount, subactivityCount }) => [active, activityCount, subactivityCount]),
    [[true, 11, 6], [false, 1, undefined]]);
  const history = historyOutput.parse((await server.call("plan_history", { planId })).structuredContent);
  assert.deepEqual(history.entries.map(({ revision }) => revision), [1, 2, 3, 4, 5]);
  assert.deepEqual(history.entries[0].hierarchy?.activities.slice(0, 2).map(({ activityId, parentActivityId }) => [activityId, parentActivityId]),
    [[parent.activityId, undefined], [a.activityId, parent.activityId]]);
  assert.deepEqual(history.entries[1].hierarchy?.activities.filter(({ status }) => status === "in_progress")
    .map(({ activityId }) => activityId), [parent.activityId, a.activityId, d.activityId, roots[6].activityId]);
  assert.equal(history.entries[2].hierarchy?.progressPercent, 45.5);
  for (const [index, reasons] of [[2, { deferredReason: "Wait for the sample batch." }],
    [4, { blockedReason: "The sample batch is missing." }]] as const) {
    const operation = history.entries[index].operation;
    assert.ok(operation.type === "update" && operation.changes.some((change) =>
      change.type === "set_status" && change.activityId === d.activityId
      && Object.entries(reasons).every(([key, value]) => change[key as keyof typeof reasons] === value)));
  }
  assert.equal((await server.call("plan_get", { planId }, "other-conversation")).structuredContent?.code, "plan_not_found");
  const completed = await write(update(5, [set(d.activityId, "completed")]));
  assert.equal(group(completed).status, "completed");
  assert.deepEqual(group(completed).subactivityProgress, { completed: 4, total: 4, percent: 100 });
  assert.deepEqual(completed.activityProgress, { completed: 6, total: 10, percent: 60 });
  assert.equal(group(completed).derivedReason, undefined);
  assert.equal((await server.call("plan_activate", activate)).structuredContent?.changed, true);
  await reject(6, [set(d.activityId, "in_progress")], "inactive_plan");
});

test("adds subactivities after work starts and reopens completed stages on scope changes", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "agent-plan-tracker-scope-"));
  const server = await start(join(dir, "plans.sqlite"));
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const detail = (title: string) => ({ title, description: "Compare the sample data." });
  const initial = planSchema.parse((await server.call("plan_create", {
    ...creation, activities: [detail("Review"), detail("Publish")],
  })).structuredContent?.plan);
  const [review, publish] = initial.activities;
  const { planId } = initial;
  const request = (expectedRevision: number, changes: Record<string, unknown>[]) =>
    ({ planId, expectedRevision, changes, operationId: randomUUID() });
  const write = async (input: ReturnType<typeof request>) =>
    planSchema.parse((await server.call("plan_update", input)).structuredContent?.plan);
  const add = (parentActivityId: string, title: string) => ({ type: "add_activity", parentActivityId, ...detail(title) });
  const set = (activityId: string, status: string) => ({ type: "set_status", activityId, status });

  const started = await write(request(1, [set(review.activityId, "in_progress")]));
  assert.equal(started.currentActivityId, review.activityId);
  const split = request(started.revision, [add(review.activityId, "Compare records"), add(review.activityId, "Check totals")]);
  const splitPlan = await write(split);
  const [stage, compare, totals] = splitPlan.activities;
  assert.equal(stage.status, "pending");
  assert.equal(compare.parentActivityId, review.activityId);
  assert.equal(splitPlan.currentActivityId, null);
  assert.deepEqual(await write(split), splitPlan);

  const finished = await write(request(splitPlan.revision,
    [compare, totals, publish].map(({ activityId }) => set(activityId, "completed"))));
  assert.equal(finished.progressPercent, 100);
  const edited = await write(request(finished.revision, [
    { type: "rename_activity", activityId: compare.activityId, title: "Compare archived records" },
  ]));
  assert.deepEqual(edited.activities.map(({ status }) => status), ["pending", "pending", "completed", "completed"]);
  assert.deepEqual(edited.activities[0].subactivityProgress, { completed: 1, total: 2, percent: 50 });
  assert.equal(edited.progressPercent, 50);

  const refinished = await write(request(edited.revision, [set(compare.activityId, "completed")]));
  assert.equal(refinished.progressPercent, 100);
  const expanded = await write(request(refinished.revision, [
    add(review.activityId, "Review differences"), add(publish.activityId, "Publish revised totals"),
  ]));
  assert.deepEqual(expanded.activities.map(({ status }) => status),
    ["pending", "completed", "completed", "pending", "pending", "pending"]);
  assert.equal(expanded.progressPercent, 0);

  const history = historyOutput.parse((await server.call("plan_history", { planId })).structuredContent);
  assert.deepEqual(history.entries.map(({ revision }) => revision), [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(history.entries[3].hierarchy?.progressPercent, 100);
  assert.equal(history.entries[4].hierarchy?.progressPercent, 50);
});

test("serializes independent SQLite processes and recovers after write contention", { timeout: 20000 }, async (t) => {
  const path = await databasePath(t);
  const local = await start(path);
  const childScript = `
    import { DatabaseSync } from "node:sqlite";
    import { startHttpServer } from ${JSON.stringify(new URL("../../../src/server/http.js", import.meta.url).href)};
    const path = process.argv[1];
    const server = await startHttpServer("", { dbPath: path, workPort: 0 });
    const lock = new DatabaseSync(path);
    let holding = false;
    process.on("message", async (command) => {
      if (command === "lock") { lock.exec("BEGIN IMMEDIATE"); holding = true; }
      if (command === "release") { lock.exec("ROLLBACK"); holding = false; }
      if (command === "stop") {
        if (holding) lock.exec("ROLLBACK");
        lock.close();
        await server.close();
        process.disconnect();
        return;
      }
      process.send(command);
    });
    process.send(server.workUrl.href);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", childScript, path],
    { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(child, "exit");
  const remote = new Client({ name: "sqlite-contention-test", version: "1.0.0" });
  try {
    const [url] = await Promise.race([
      once(child, "message"),
      exited.then(([code]) => { throw new Error(`SQLite worker exited before startup (${code}).`); }),
    ]);
    assert.equal(typeof url, "string");
    await remote.connect(new StreamableHTTPClientTransport(new URL(url)));
    const remoteUpdate = (args: Record<string, unknown>) => remote.callTool({
      name: "plan_update", arguments: args, _meta: { "openai/session": "synthetic-conversation" },
    });
    /** Coordinates acquiring or releasing the SQLite lock in the paired process over IPC. */
    async function command(value: "lock" | "release") {
      const response = once(child, "message");
      child.send(value);
      const [acknowledged] = await response;
      assert.equal(acknowledged, value);
    }

    const created = await local.call("plan_create", creation);
    const plan = planSchema.parse(created.structuredContent?.plan);
    const update = (operationId: string, expectedRevision: number, title: string) => ({
      operationId, expectedRevision, planId: plan.planId,
      changes: [{ type: "rename_activity", activityId: plan.activities[0].activityId, title }],
    });
    const [first, second] = await Promise.all([
      local.call("plan_update", update("race-local", 1, "Local change")),
      remoteUpdate(update("race-remote", 1, "Remote change")),
    ]);
    const winners = [first, second].filter((result) => !result.isError);
    assert.equal(winners.length, 1);
    assert.equal(planSchema.parse((winners[0].structuredContent as { plan?: unknown })?.plan).revision, 2);
    const conflict = [first, second].find((result) => result.isError);
    assert.deepEqual(conflict?.structuredContent, { code: "revision_conflict", revision: 2 });

    const duplicate = update("race-duplicate", 2, "Same change");
    const [written, replay] = await Promise.all([local.call("plan_update", duplicate), remoteUpdate(duplicate)]);
    assert.deepEqual(replay.structuredContent, written.structuredContent);
    assert.equal(planSchema.parse(written.structuredContent?.plan).revision, 3);

    await command("lock");
    const retry = update("contended", 3, "Change after lock release");
    const started = performance.now();
    const blocked = await local.call("plan_update", retry);
    const waited = performance.now() - started;
    t.diagnostic(`Busy write returned after ${Math.round(waited)} ms: ${JSON.stringify(blocked.content)}`);
    assert.ok(waited >= 4500 && waited < 5500, `retry budget outside expected range (${waited} ms)`);
    assert.equal(blocked.isError, true);
    assert.deepEqual(blocked.structuredContent, { code: "storage_busy" });
    assert.deepEqual(blocked.content, [{
      type: "text", text: "storage_busy: Storage is temporarily busy. Reload and reconcile the current state before retrying.",
    }]);
    const before = historyOutput.parse((await local.call("plan_history", { planId: plan.planId })).structuredContent);
    assert.deepEqual(before.entries.map(({ revision }) => revision), [1, 2, 3]);

    await command("release");
    const recovered = await remoteUpdate(retry);
    assert.equal(planSchema.parse((recovered.structuredContent as { plan?: unknown })?.plan).revision, 4);
    const after = historyOutput.parse((await local.call("plan_history", { planId: plan.planId })).structuredContent);
    assert.deepEqual(after.entries.map(({ revision }) => revision), [1, 2, 3, 4]);
    assert.equal(after.entries.at(-1)?.operationId, retry.operationId);
    assert.deepEqual((await local.call("plan_update", retry)).structuredContent, recovered.structuredContent);
  } finally {
    await remote.close();
    await local.close();
    if (child.connected) child.send("stop");
    assert.deepEqual(await exited, [0, null]);
  }
});

test("retries across entries, rolls back a busy commit, and cancels disconnected writes", { timeout: 15000 }, async (t) => {
  const path = await databasePath(t);
  const server = await startHttpServer("", { dbPath: path, workPort: 0, codexPort: 0 });
  const clients = ["work", "codex"].map(name => new Client({ name, version: "1.0.0" }));
  const locker = new DatabaseSync(path);
  const aborted = new AbortController();
  try {
    await clients[0].connect(new StreamableHTTPClientTransport(server.workUrl));
    await clients[1].connect(new StreamableHTTPClientTransport(server.codexUrl!, {
      fetch: (input, init) => {
        // Closes the HTTP request in addition to cancelling the SDK local wait.
        const signal = typeof init?.body === "string" && init.body.includes('"cancel-on-disconnect"')
          ? AbortSignal.any([aborted.signal, ...(init.signal ? [init.signal] : [])]) : init?.signal;
        return fetch(input, { ...init, signal });
      },
    }));
    const call = (entry: number, name: string, args: Record<string, unknown>, signal?: AbortSignal) =>
      clients[entry].callTool({ name, arguments: args, _meta: entry ? { threadId: "retry" } : { "openai/session": "retry" } },
        { signal }).then(result => ({ ...result, structuredContent: result.structuredContent as Record<string, unknown> | undefined }));
    const plans = await Promise.all(clients.map(async (_, i) => planSchema.parse(
      (await call(i, "plan_create", { ...creation, operationId: randomUUID() })).structuredContent?.plan)));
    const writeArgs = (entry: number, expectedRevision: number) => ({
      planId: plans[entry].planId, expectedRevision, operationId: randomUUID(),
      changes: [{ type: "rename_activity", title: "Change " + expectedRevision, activityId: plans[entry].activities[0].activityId }],
    });
    // A retained read allows BEGIN IMMEDIATE but prevents COMMIT in rollback-journal mode.
    locker.exec("BEGIN");
    locker.prepare("SELECT COUNT(*) FROM plan_revisions").get();
    const request = writeArgs(0, 1);
    const results = Promise.all([
      call(0, "plan_update", request),
      call(0, "plan_update", request),
      delay(80).then(() => call(0, "plan_update", writeArgs(0, 1))),
      call(1, "plan_update", writeArgs(1, 1)),
    ]);
    await delay(300);
    const reads = await Promise.all(clients.map((_, i) => call(i, "plan_get", {})));
    for (const read of reads) assert.equal(lookupOutput.parse(read.structuredContent).result.status, "snapshot");
    assert.equal(locker.prepare("SELECT COUNT(*) AS count FROM plan_revisions").get()?.count, 2);
    locker.exec("ROLLBACK");
    const [first, duplicate, competing, codex] = await results;
    const work = [first, competing].find(result => !result.isError)!;
    const conflict = [first, competing].find(result => result.isError)!;
    assert.deepEqual(conflict.structuredContent, { code: "revision_conflict", revision: 2 });
    assert.deepEqual(duplicate.structuredContent, first.structuredContent);
    assert.equal(planSchema.parse(work.structuredContent?.plan).revision, 2);
    assert.equal(planSchema.parse(codex.structuredContent?.plan).revision, 2);

    locker.exec("BEGIN IMMEDIATE");
    const pending = call(1, "plan_update", { ...writeArgs(1, 2), operationId: "cancel-on-disconnect" }, aborted.signal);
    const cancelled = assert.rejects(pending);
    await delay(250);
    aborted.abort();
    await cancelled;
    // Allows the paired process to receive shutdown while the write remains blocked.
    await delay(150);
    locker.exec("ROLLBACK");
    await delay(200);
    const history = historyOutput.parse((await call(1, "plan_history", {})).structuredContent);
    assert.deepEqual(history.entries.map(row => row.revision), [1, 2]);

    locker.exec("BEGIN IMMEDIATE");
    const shutdownWrite = call(0, "plan_update", writeArgs(0, 2)).catch(() => undefined);
    await delay(250);
    await server.close();
    locker.exec("ROLLBACK");
    await shutdownWrite;
    assert.equal(locker.prepare("SELECT COUNT(*) AS count FROM plan_revisions").get()?.count, 4);
  } finally {
    aborted.abort();
    locker.close();
    await Promise.all(clients.map(client => client.close()));
    await server.close();
  }
});
