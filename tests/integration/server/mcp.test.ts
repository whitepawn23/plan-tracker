/**
 * Streamable HTTP MCP tests with in-memory SQLite and synthetic metadata.
 * Verify advertised contracts, writes, isolation, and diagnostics; tests
 * clients opened by the suite are closed in the `after` hook.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { request } from "node:http";
import { after, before, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { listOutput, lookupOutput, panelOutput, planSchema, readOutput } from "../../../src/domain/contracts.js";
import { startHttpServer } from "../../../src/server/http.js";
import { createWriteRetry } from "../../../src/server/write-retry.js";
import { RetryableSqliteContention } from "../../../src/storage/sqlite.js";

const logs: string[] = [];
const html = await readFile(new URL("../../../panel.html", import.meta.url), "utf8");
let server: Awaited<ReturnType<typeof startHttpServer>> | undefined;
const clients: Client[] = [];
let endpoint: URL;
let client: Client;

/** Negotiates a specific version to compare compatible MCP contracts. */
async function connect(protocolVersion: string) {
  const connection = new Client({ name: "contract-test", version: "1.0.0" }, {
    supportedProtocolVersions: [protocolVersion],
    versionNegotiation: { mode: protocolVersion === "2026-07-28" ? { pin: protocolVersion } : "legacy" },
  });
  clients.push(connection);
  await connection.connect(new StreamableHTTPClientTransport(endpoint));
  return connection;
}

before(async () => {
  server = await startHttpServer(html, { workPort: 0, codexPort: 0, log: (line) => logs.push(line) });
  endpoint = server.workUrl;
  client = await connect("2026-07-28");
});

after(async () => {
  await Promise.all(clients.map((connection) => connection.close()));
  await server?.close();
});

/** Distinct synthetic contexts for verifying isolation and redaction. */
const sessionA = { "openai/session": "synthetic-private-session-a" };
const sessionB = { "openai/session": "synthetic-private-session-b" };
/** Builds a valid request with synthetic data for each case. */
const makePlan = (title: string) => ({
  title, objective: "Review synthetic records", operationId: randomUUID(),
  description: "Detect discrepancies in the sample records.",
  activities: [
    { title: "Inspect", description: "Find incomplete records." },
    { title: "Compare", description: "Compare records with the catalog." },
    { title: "Verify", description: "Review anomaly counts." },
  ],
});
/** Sends a call through the MCP session shared by this suite. */
async function call(name: string, args = {}, metadata?: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args, _meta: metadata });
  return { ...result, structuredContent: result.structuredContent as Record<string, unknown> | undefined };
}

test("discovers seven tools, server instructions and the thread UI resource", async () => {
  for (const connection of [client, await connect("2025-11-25")]) {
    const { tools } = await connection.listTools();
    assert.deepEqual(tools.map(({ name }) => name).sort(), ["plan_activate", "plan_create", "plan_get", "plan_history", "plan_list", "plan_panel", "plan_update"]);
    const update = tools.find(({ name }) => name === "plan_update");
    assert.match(update?.description ?? "", /Never use set_status on an activity with children/);
    const history = tools.find(({ name }) => name === "plan_history");
    assert.equal(history?.annotations?.readOnlyHint, true);
    assert.equal(history?.inputSchema.type, "object");
    assert.equal(history?.outputSchema?.type, "object");
    const instructions = connection.getInstructions() ?? "";
    assert.match(instructions, /including complex work with text deliverables/);
    assert.match(instructions, /Save requested work plans with concrete stages even when execution starts later/);
    assert.match(instructions, /Skip simple requests, exploratory outlines, and requests to keep the plan only in chat/);
    assert.match(instructions, /Start with plan_get\(\{\}\) and reuse a matching plan/);
    for (const tool of tools) {
      assert.ok(tool.title?.trim());
      assert.ok(tool.description?.trim());
      assert.equal(tool.annotations?.readOnlyHint, !["plan_activate", "plan_create", "plan_update"].includes(tool.name));
    }
    const panel = tools.find(({ name }) => name === "plan_panel")!;
    assert.equal(panel.title, "Work plan panel");
    const uri = "ui://agent-plan-tracker/v6/panel.html";
    assert.deepEqual(panel._meta?.["openai/ui"], { entrypoints: [{ type: "thread" }] });
    assert.deepEqual(panel._meta?.ui, { resourceUri: uri, visibility: ["model", "app"] });
    for (const resourceUri of [uri, "ui://agent-plan-tracker/v4/panel.html", "ui://agent-plan-tracker/v5/panel.html"]) {
      const resource = await connection.readResource({ uri: resourceUri });
      assert.equal(resource.contents[0].mimeType, "text/html;profile=mcp-app");
      assert.ok("text" in resource.contents[0]);
      assert.equal(resource.contents[0].text, html);
    }
    const bootstrap = await connection.callTool({ name: "plan_panel", arguments: {} });
    assert.deepEqual(bootstrap.structuredContent, { result: { status: "unbound" } });
  }
});

test("writes are atomic, revisioned and idempotent, with optimistic concurrency", async () => {
  const input = makePlan("Review exercise");
  const { description, ...missingDescription } = input;
  for (const args of [missingDescription, { ...input, description: "  " }, { ...input, description: "x".repeat(241) }]) {
    assert.equal((await call("plan_create", args, sessionA)).isError, true);
  }
  const created = await call("plan_create", input, sessionA);
  const initial = planSchema.parse(created.structuredContent?.plan);
  assert.equal(initial.revision, 1);
  assert.equal(initial.currentActivityId, null);
  assert.deepEqual(initial.activities.map(({ status }) => status), ["pending", "pending", "pending"]);
  assert.equal(initial.description, description);
  assert.deepEqual((await call("plan_create", input, sessionA)).structuredContent, created.structuredContent);
  assert.equal((await call("plan_create", { ...input, title: "Otro" }, sessionA)).structuredContent?.code, "operation_conflict");
  assert.equal((await call("plan_create", makePlan("Otro"), sessionA)).structuredContent?.code, "selection_conflict");
  const [first, second, third] = initial.activities.map(({ activityId }) => activityId);
  const mutation = (expectedRevision: number, changes: { type: string; activityId: string; status?: string; blockedReason?: string }[]) => ({
    planId: initial.planId, expectedRevision, operationId: randomUUID(), changes,
  });
  const start = mutation(1, [{ type: "set_status", activityId: first, status: "in_progress" }]);
  const inProgress = await call("plan_update", start, sessionA);
  assert.equal(planSchema.parse(inProgress.structuredContent?.plan).currentActivityId, first);
  assert.deepEqual((await call("plan_update", start, sessionA)).structuredContent, inProgress.structuredContent);
  const otherActive = mutation(2, [{ type: "set_status", activityId: second, status: "in_progress" }]);
  const parallel = planSchema.parse((await call("plan_update", otherActive, sessionA)).structuredContent?.plan);
  assert.equal(parallel.currentActivityId, first);
  assert.deepEqual(parallel.activities.map(({ status }) => status), ["in_progress", "in_progress", "pending"]);
  const noReason = mutation(3, [{ type: "set_status", activityId: second, status: "blocked" }]);
  assert.equal((await call("plan_update", noReason, sessionA)).structuredContent?.code, "invalid_blocker");
  assert.deepEqual((await call("plan_get", { planId: initial.planId, knownRevision: 3 }, sessionA)).structuredContent,
    { result: { status: "unchanged", planId: initial.planId, revision: 3 }, selectionRevision: 1 });

  const changes = [
    { type: "set_status", activityId: first, status: "completed" },
    { type: "set_status", activityId: second, status: "blocked", blockedReason: "A synthetic record is missing." },
    { type: "set_status", activityId: third, status: "cancelled" },
  ];
  const writes = await Promise.all([
    call("plan_update", mutation(3, changes), sessionA),
    call("plan_update", mutation(3, changes), sessionA),
  ]);
  const winner = writes.find((result) => !result.isError)!;
  const updated = planSchema.parse(winner.structuredContent?.plan);
  assert.equal(updated.revision, 4);
  assert.equal(updated.progressPercent, 50);
  assert.equal(updated.activities[1].blockedReason, "A synthetic record is missing.");
  assert.equal(updated.currentActivityId, null);
  assert.deepEqual(writes.find(({ isError }) => isError)?.structuredContent, { code: "revision_conflict", revision: 4 });

  const implicitReopen = mutation(4, [{ type: "set_status", activityId: first, status: "pending" }]);
  assert.equal((await call("plan_update", implicitReopen, sessionA)).structuredContent?.code, "invalid_transition");
  const reopen = mutation(4, [{ type: "reopen_activity", activityId: first }]);
  assert.equal(planSchema.parse((await call("plan_update", reopen, sessionA)).structuredContent?.plan).activities[0].status, "pending");
});

test("isolates automatic lookups, supports manual panel recovery and redacts raw metadata", async () => {
  const logStart = logs.length;
  const correlationA = { "openai/session": "synthetic-private-session-correlation-a" };
  const expected = planSchema.parse((await call("plan_create", makePlan("Conversation A"), correlationA)).structuredContent?.plan);
  const lookupA = await call("plan_get", { view: "panel" }, correlationA);
  const a = readOutput.parse(lookupA.structuredContent?.result);
  assert.equal(a.status, "snapshot");
  assert.deepEqual(a.plan, expected);
  const planB = planSchema.parse((await call("plan_create", makePlan("Conversation B"), sessionB)).structuredContent?.plan);
  assert.notEqual(planB.planId, a.plan.planId);
  assert.equal((await call("plan_get", { planId: a.plan.planId }, sessionB)).structuredContent?.code, "plan_not_found");
  assert.deepEqual((await call("plan_get", { view: "panel" }, sessionB)).structuredContent,
    { result: { status: "snapshot", plan: planB }, selectionRevision: 1 });
  assert.deepEqual((await call("plan_get", { view: "panel" })).structuredContent, { result: { status: "unbound" } });
  assert.equal((await call("plan_get", { planId: a.plan.planId, view: "panel", includePlans: true }, sessionB)).structuredContent?.code,
    "plan_not_found");
  assert.deepEqual((await call("plan_get", { planId: a.plan.planId, view: "panel", manualReference: true }, sessionB)).structuredContent,
    { result: a, selectionRevision: 1 });
  assert.deepEqual((await call("plan_get", { planId: a.plan.planId, view: "panel", manualReference: true })).structuredContent,
    { result: a });

  const records = logs.slice(logStart).map((line) => JSON.parse(line));
  const firstLabel = records[0].session;
  assert.match(firstLabel, /^context-[0-9a-f]{24}$/);
  assert.equal(records[1].session, firstLabel);
  assert.equal(records[1].source, "panel");
  assert.notEqual(records[2].session, firstLabel);
  assert.ok(records.some(({ source, session }) => source === "panel" && session === "absent"));
  assert.doesNotMatch(logs.join("\n"), /synthetic-private-session|Review synthetic records|Bearer/);
  assert.ok(!logs.join("\n").includes(a.plan.planId));
});

test("rejects invalid input and unexpected HTTP origins", async () => {
  const invalid = await call("plan_create", { title: "Missing objective" });
  assert.equal(invalid.isError, true);
  const crossOrigin = await fetch(endpoint, { method: "POST", headers: { Origin: "https://externo.example" } });
  assert.equal(crossOrigin.status, 403);
  const wrongHost = await new Promise<number | undefined>((resolve, reject) => {
    request(endpoint, { method: "POST", headers: { Host: "externo.example" } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    }).on("error", reject).end();
  });
  assert.equal(wrongHost, 403);
});

test("refreshes a Work panel across missing or mismatched session metadata using its opening grant", async () => {
  const diagnosticStart = logs.length;
  const openingContext = { "openai/session": "synthetic-panel-opening" };
  const otherContext = { "openai/session": "synthetic-other-panel" };
  const openedPlan = planSchema.parse((await call("plan_create", makePlan("Panel opening"), openingContext)).structuredContent?.plan);
  const otherPlan = planSchema.parse((await call("plan_create", makePlan("Other panel"), otherContext)).structuredContent?.plan);
  const opened = await call("plan_panel", {}, openingContext);
  const grant = opened._meta?.panelReadGrant;
  const { refreshReference: reference, refreshHandle: handle } = panelOutput.parse(opened.structuredContent);
  assert.equal(typeof grant, "string");
  assert.equal(typeof reference, "string");
  assert.ok(handle);
  assert.notEqual(handle, openedPlan.planId);
  assert.notEqual(reference, grant);
  assert.ok(!JSON.stringify(opened.structuredContent).includes(String(grant)));
  assert.equal((await call("plan_panel", { planId: openedPlan.planId }, otherContext)).isError, true);
  const unboundOpening = await call("plan_panel", {});
  assert.equal(unboundOpening._meta?.panelReadGrant, undefined);
  const unboundOutput = panelOutput.parse(unboundOpening.structuredContent);
  assert.equal(unboundOutput.refreshReference, undefined);
  assert.equal(unboundOutput.refreshHandle, undefined);

  const args = { view: "panel", planId: openedPlan.planId, panelReadGrant: grant, includePlans: true };
  for (const metadata of [undefined, otherContext]) {
    assert.deepEqual((await call("plan_get", args, metadata)).structuredContent,
      { result: { status: "snapshot", plan: openedPlan } });
  }
  assert.deepEqual((await call("plan_get", { ...args, knownRevision: 1 })).structuredContent,
    { result: { status: "unchanged", planId: openedPlan.planId, revision: 1 } });
  const updated = await call("plan_update", {
    planId: openedPlan.planId, operationId: randomUUID(), expectedRevision: 1,
    changes: [{ type: "set_status", activityId: openedPlan.activities[0].activityId, status: "completed" }],
  }, openingContext);
  const updatedPlan = planSchema.parse(updated.structuredContent?.plan);
  assert.equal(updatedPlan.revision, 2);
  assert.deepEqual((await call("plan_get", { ...args, knownRevision: 1 }, otherContext)).structuredContent,
    { result: { status: "snapshot", plan: updatedPlan } });
  const compatibilityArgs = { ...args, panelReadGrant: reference };
  assert.deepEqual((await call("plan_get", { ...compatibilityArgs, knownRevision: 1 })).structuredContent,
    { result: { status: "snapshot", plan: updatedPlan } });
  assert.equal((await call("plan_get", { ...compatibilityArgs, planId: otherPlan.planId })).structuredContent?.code, "plan_not_found");
  const legacyArgs = { view: "panel", planId: handle, includePlans: true };
  assert.deepEqual((await call("plan_get", { ...legacyArgs, knownRevision: 1 }, otherContext)).structuredContent,
    { result: { status: "snapshot", plan: updatedPlan } });
  assert.deepEqual((await call("plan_get", { ...legacyArgs, knownRevision: 2 })).structuredContent,
    { result: { status: "unchanged", planId: openedPlan.planId, revision: 2 } });
  assert.equal((await call("plan_get", { planId: handle }, openingContext)).structuredContent?.code, "plan_not_found");
  assert.equal((await call("plan_get", { ...legacyArgs, manualReference: true })).structuredContent?.code, "plan_not_found");
  assert.equal((await call("plan_history", { planId: handle }, openingContext)).structuredContent?.code, "plan_not_found");
  assert.equal((await call("plan_get", { ...args, planId: otherPlan.planId }, otherContext)).structuredContent?.code, "plan_not_found");
  assert.equal((await call("plan_get", { ...args, panelReadGrant: `1.${"0".repeat(64)}` })).structuredContent?.code, "plan_not_found");
  assert.equal((await call("plan_get", { ...args, view: undefined })).structuredContent?.code, "invalid_plan");
  assert.equal((await call("plan_get", { ...args, manualReference: true })).structuredContent?.code, "invalid_plan");
  const secondPlan = planSchema.parse((await call("plan_create", {
    ...makePlan("Second panel plan"), expectedSelectionRevision: 1, replaceUnfinished: true,
  }, openingContext)).structuredContent?.plan);
  const scoped = { view: "panel", navigationReference: { planId: openedPlan.planId, grant: reference } };
  for (const metadata of [undefined, otherContext]) {
    const followed = lookupOutput.parse((await call("plan_get", scoped, metadata)).structuredContent);
    assert.deepEqual(followed.result, { status: "snapshot", plan: secondPlan });
    assert.deepEqual(followed.navigation?.plans.map(({ planId, active }) => [planId, active]),
      [[secondPlan.planId, true], [openedPlan.planId, false]]);
    const selected = lookupOutput.parse((await call("plan_get", { ...scoped, planId: openedPlan.planId }, metadata)).structuredContent);
    assert.deepEqual(selected.result, { status: "snapshot", plan: updatedPlan });
    assert.deepEqual(selected.navigation, followed.navigation);
    assert.equal((await call("plan_get", { ...scoped, planId: otherPlan.planId }, metadata)).structuredContent?.code,
      "plan_not_found");
  }
  assert.equal((await call("plan_get", { ...scoped, manualReference: true })).structuredContent?.code, "invalid_plan");
  assert.equal((await call("plan_get", { ...scoped, navigationReference: { ...scoped.navigationReference, planId: otherPlan.planId } })).structuredContent?.code,
    "plan_not_found");
  const panelLookup = { view: "panel", planId: openedPlan.planId };
  await call("plan_get", panelLookup);
  await call("plan_get", { ...panelLookup, manualReference: true });
  const diagnostics = logs.slice(diagnosticStart).map((line) => JSON.parse(line));
  for (const [source, outcome] of [["panel", "plan_not_found"], ["panel-grant", "snapshot"],
    ["panel-grant", "plan_not_found"], ["panel-manual", "snapshot"]]) {
    assert.ok(diagnostics.some((entry) => entry.source === source && entry.outcome === outcome));
  }
  assert.ok(server?.codexUrl);
  const codex = new Client({ name: "panel-grant-codex-isolation", version: "1.0.0" });
  clients.push(codex);
  await codex.connect(new StreamableHTTPClientTransport(server.codexUrl));
  const rejected = await codex.callTool({ name: "plan_get", arguments: args, _meta: { threadId: "synthetic-thread" } });
  assert.deepEqual(rejected.structuredContent, { code: "invalid_plan" });
  const rejectedReference = await codex.callTool({ name: "plan_get", arguments: compatibilityArgs, _meta: { threadId: "synthetic-thread" } });
  assert.deepEqual(rejectedReference.structuredContent, { code: "invalid_plan" });
  const rejectedHandle = await codex.callTool({ name: "plan_get", arguments: legacyArgs, _meta: { threadId: "synthetic-thread" } });
  assert.deepEqual(rejectedHandle.structuredContent, { code: "plan_not_found" });
  const rejectedNavigation = await codex.callTool({ name: "plan_get", arguments: scoped, _meta: { threadId: "synthetic-thread" } });
  assert.deepEqual(rejectedNavigation.structuredContent, { code: "invalid_plan" });
  assert.ok(!logs.some((line) => line.includes(String(grant)) || line.includes(String(reference)) || line.includes(handle)));
});

test("selects and pages independent plans with guarded switches and scoped history", async () => {
  const context = { "openai/session": "synthetic-multiple-plans" };
  const invoke = (name: string, args: Record<string, unknown> = {}) => call(name, args, context);
  const create = async (args: Record<string, unknown>) => planSchema.parse((await invoke("plan_create", args)).structuredContent?.plan);
  const current = async () => lookupOutput.parse((await invoke("plan_get")).structuredContent);
  const activate = (planId: string, expectedSelectionRevision: number) => ({
    planId, expectedSelectionRevision, replaceUnfinished: true, operationId: randomUUID(),
  });
  const update = (planId: string | undefined, expectedRevision: number, changes: object[], expectedSelectionRevision?: number) => ({
    planId, expectedRevision, changes, expectedSelectionRevision, operationId: randomUUID(),
  });
  const change = (activityId: string, status: string) => ({ type: "set_status", activityId, status });
  const first = await create(makePlan("Objetivo repetible"));
  const firstId = first.activities[0].activityId;
  assert.deepEqual(await current(), { result: { status: "snapshot", plan: first }, selectionRevision: 1 });
  assert.equal((await invoke("plan_create", { ...makePlan("Otro"), expectedSelectionRevision: 1 })).structuredContent?.code, "unfinished_plan");
  await invoke("plan_update", update(first.planId, 1, [change(firstId, "in_progress")]));
  assert.equal((await invoke("plan_create", { ...makePlan("Otro"), expectedSelectionRevision: 1, replaceUnfinished: true })).structuredContent?.code, "active_activity");
  await invoke("plan_update", update(first.planId, 2, [change(firstId, "pending")]));

  const secondArgs = { ...makePlan(first.title), expectedSelectionRevision: 1, replaceUnfinished: true };
  const competitors = await Promise.all([invoke("plan_create", secondArgs), invoke("plan_create", {
    ...secondArgs, operationId: randomUUID(),
  })]);
  assert.equal(competitors.filter((result) => !result.isError).length, 1);
  assert.equal(competitors.find((result) => result.isError)?.structuredContent?.code, "selection_conflict");
  const second = planSchema.parse(competitors.find((result) => !result.isError)?.structuredContent?.plan);
  const finished = await invoke("plan_update", update(second.planId, 1, second.activities.map(({ activityId }) =>
    change(activityId, "completed"))));
  assert.equal(planSchema.parse(finished.structuredContent?.plan).progressPercent, 100);
  assert.equal((await current()).selectionRevision, 2);
  const third = await create({ ...makePlan("Tercer objetivo"), expectedSelectionRevision: 2 });
  assert.notEqual(first.planId, second.planId);

  const page = listOutput.parse((await invoke("plan_list", { limit: 1 })).structuredContent);
  assert.deepEqual(page.plans.map(({ planId, active }) => [planId, active]), [[third.planId, true]]);
  const rest = listOutput.parse((await invoke("plan_list", { cursor: page.nextCursor })).structuredContent);
  assert.deepEqual(rest.plans.map(({ planId, active }) => [planId, active]), [[second.planId, false], [first.planId, false]]);
  assert.equal(Object.hasOwn(rest.plans[0], "activities"), false);
  assert.equal((await invoke("plan_get", { planId: first.planId })).structuredContent?.selectionRevision, 3);
  assert.equal(((await invoke("plan_history", { planId: first.planId })).structuredContent?.entries as unknown[]).length, 3);
  assert.equal((await invoke("plan_history")).structuredContent?.planId, third.planId);
  assert.equal((await invoke("plan_update", update(first.planId, 3, [change(firstId, "in_progress")]))).structuredContent?.code, "inactive_plan");
  assert.equal((await call("plan_activate", activate(first.planId, 3), sessionB)).structuredContent?.code, "plan_not_found");
  assert.equal((await call("plan_update", update(first.planId, 3, [change(firstId, "in_progress")]), sessionB)).structuredContent?.code, "plan_not_found");
  assert.equal((await call("plan_history", { planId: first.planId }, sessionB)).structuredContent?.code, "plan_not_found");
  assert.ok(listOutput.parse((await call("plan_list", {}, sessionB)).structuredContent).plans.every(({ planId }) => planId !== first.planId));
  assert.equal((await call("plan_list", {})).structuredContent?.code, "context_required");
  assert.equal((await call("plan_create", makePlan("Missing context"))).structuredContent?.code, "context_required");
  assert.equal((await invoke("plan_get", { planId: randomUUID() })).structuredContent?.code, "plan_not_found");

  const start = await invoke("plan_update", update(third.planId, 1, [change(third.activities[0].activityId, "in_progress")]));
  assert.ok(!start.isError);
  assert.equal((await invoke("plan_activate", activate(first.planId, 3))).structuredContent?.code, "active_activity");
  await invoke("plan_update", update(third.planId, 2, [change(third.activities[0].activityId, "pending")]));
  const switched = activate(first.planId, 3);
  const selections = await Promise.all([invoke("plan_activate", switched), invoke("plan_activate", activate(second.planId, 3))]);
  assert.equal(selections.filter((result) => !result.isError).length, 1);
  const active = selections.find((result) => !result.isError)!.structuredContent!.planId as string;
  const inactive = active === first.planId ? second.planId : first.planId;
  assert.equal((await invoke("plan_list", { cursor: page.nextCursor })).structuredContent?.code, "invalid_cursor");
  assert.equal((await invoke("plan_update", update(undefined, 3, [{ type: "add_activity", title: "New activity", description: "Verify an additional case." }], 3))).structuredContent?.code, "selection_conflict");
  const same = { planId: active, operationId: randomUUID() };
  assert.deepEqual((await invoke("plan_activate", same)).structuredContent, { planId: active, selectionRevision: 4, changed: false });
  const switchRequest = activate(inactive, 4);
  assert.deepEqual((await invoke("plan_activate", switchRequest)).structuredContent, { planId: inactive, selectionRevision: 5, changed: true });
  assert.deepEqual((await invoke("plan_activate", switchRequest)).structuredContent, { planId: inactive, selectionRevision: 5, changed: true });
  assert.deepEqual((await invoke("plan_activate", same)).structuredContent, { planId: active, selectionRevision: 4, changed: false });
  const selected = await current();
  assert.equal(selected.result.status, "snapshot");
  if (selected.result.status !== "snapshot") throw new Error("No active plan");
  assert.equal(selected.result.plan.planId, inactive);
  const { revision, activities } = selected.result.plan;
  assert.equal(revision, inactive === first.planId ? 3 : 2);
  const write = update(undefined, revision, [{ type: "rename_activity", activityId: activities[0].activityId, title: "Synthetic revision" }], 5);
  const written = await invoke("plan_update", write);
  assert.equal(planSchema.parse(written.structuredContent?.plan).planId, inactive);
  assert.deepEqual((await invoke("plan_update", write)).structuredContent, written.structuredContent);
  const target = readOutput.parse((await invoke("plan_get", { planId: active })).structuredContent?.result);
  assert.equal(target.status, "snapshot");
  const [switchResult, writeResult] = await Promise.all([
    invoke("plan_activate", activate(active, 5)),
    invoke("plan_update", update(undefined, revision + 1, [
      { type: "add_activity", title: "Control", description: "Verify another test case." },
    ], 5)),
  ]);
  assert.equal(switchResult.structuredContent?.planId, active);
  if (writeResult.isError) assert.equal(writeResult.structuredContent?.code, "selection_conflict");
  else assert.equal(planSchema.parse(writeResult.structuredContent?.plan).planId, inactive);
  assert.deepEqual((await current()).result, target);
});

test("matches navigation and keyset pages while keeping revision checks scoped", async () => {
  const context = { "openai/session": "query-equivalence" };
  const create = (title: string, expectedSelectionRevision: number) =>
    call("plan_create", { ...makePlan(title), replaceUnfinished: true, expectedSelectionRevision }, context);
  for (let i = 0; i < 5; i++) assert.ok(!(await create("Plan " + i, i)).isError);
  const full = listOutput.parse((await call("plan_list", { limit: 50 }, context)).structuredContent);
  const ids = full.plans.map(plan => plan.planId);
  const first = listOutput.parse((await call("plan_list", { limit: 2 }, context)).structuredContent);
  const second = listOutput.parse((await call("plan_list", { limit: 2, cursor: first.nextCursor }, context)).structuredContent);
  const last = listOutput.parse((await call("plan_list", { limit: 2, cursor: second.nextCursor }, context)).structuredContent);
  assert.deepEqual([...first.plans, ...second.plans, ...last.plans], full.plans);
  assert.equal(last.nextCursor, null);
  const read = (metadata = context) => call("plan_get",
    { planId: ids[0], knownRevision: 1, view: "panel", includePlans: true }, metadata);
  const unchanged = lookupOutput.parse((await read()).structuredContent);
  assert.deepEqual(unchanged.result, { status: "unchanged", planId: ids[0], revision: 1 });
  assert.deepEqual(unchanged.navigation?.plans.map(plan => plan.planId), ids);
  assert.equal((await read(sessionB)).structuredContent?.code, "plan_not_found");
  assert.ok(!(await call("plan_activate", {
    planId: ids[1], expectedSelectionRevision: 5, operationId: randomUUID(), replaceUnfinished: true,
  }, context)).isError);
  assert.equal((await call("plan_list", { limit: 2, cursor: first.nextCursor }, context)).structuredContent?.code, "invalid_cursor");
  const switched = lookupOutput.parse((await read()).structuredContent);
  assert.equal(switched.selectionRevision, 6);
  assert.equal(switched.navigation?.plans[0].planId, ids[1]);
  assert.deepEqual(switched.result, unchanged.result);
});

test("bounds pending write retries and releases capacity after cancellation", async () => {
  const shutdown = new AbortController();
  const request = new AbortController();
  let signal = request.signal;
  const retry = createWriteRetry(shutdown.signal, () => signal);
  const busy = new RetryableSqliteContention(new Error("locked"));
  const attempt = () => { throw busy; };
  const pending = Array.from({ length: 32 }, () => assert.rejects(retry(attempt), { name: "AbortError" }));
  await assert.rejects(retry(attempt), error => error === busy);
  request.abort();
  await Promise.all(pending);

  signal = new AbortController().signal;
  let attempts = 0;
  assert.equal(await retry(() => {
    if (++attempts === 1) throw busy;
    return "written";
  }), "written");
  assert.equal(attempts, 2);
  shutdown.abort();
  await assert.rejects(retry(() => assert.fail("Attempted a write after shutdown")), { name: "AbortError" });
});
