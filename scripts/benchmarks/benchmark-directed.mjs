/** Ejecutor de escenarios dirigidos de estabilidad, contención, sondeo y diagnósticos. */
import assert from 'node:assert/strict';
import { fork, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { fingerprintRuntime, RUNTIME_FINGERPRINT_ALGORITHM } from './runtime-fingerprint.mjs';

const mode = process.argv[2];
assert(['soak', 'contention', 'polling', 'diagnostics', 'policy'].includes(mode));
const dir = await mkdtemp(resolve('dist/bench-' + mode + '-'));
const dbPath = join(dir, 'synthetic.sqlite');
const output = join(dir, 'samples.ndjson');
/** Añade un evento sintético con marca temporal a la muestra NDJSON de esta corrida. */
const emit = (value) => appendFile(output, JSON.stringify({ at: new Date().toISOString(), ...value }) + '\n');
let childOptions;
const buildRoot = process.env.TRACKER_BENCHMARK_SERVER
  ? resolve(dirname(process.env.TRACKER_BENCHMARK_SERVER), '..', '..', '..')
  : resolve('.');
const runtimeRoot = join(buildRoot, 'dist/src');
const runtimeSha256 = await fingerprintRuntime(runtimeRoot);
const diagnostics = process.argv.includes('--diagnostics');
if (mode === 'diagnostics') {
  const copy = join(dir, 'instrumented');
  await mkdir(join(copy, 'dist'), { recursive: true });
  await cp(join(buildRoot, 'dist/src'), join(copy, 'dist/src'), { recursive: true });
  await cp(join(buildRoot, 'package.json'), join(copy, 'package.json'));
  const compiledMcp = join(copy, 'dist/src/server/mcp.js');
  const original = await readFile(compiledMcp, 'utf8');
  const marker = 'const contextLabels = new Map();';
  if (original.includes(marker)) {
    assert.equal(original.split(marker).length, 2);
    await writeFile(compiledMcp, original.replace(marker,
      marker + '\n    (globalThis.benchmarkLabelMaps ??= []).push(contextLabels);'));
  } else {
    assert(original.includes('diagnosticKey') && !original.includes('contextLabels'));
  }
  childOptions = {
    execArgv: ['--expose-gc'],
    env: { ...process.env, TRACKER_BENCHMARK_SERVER: join(copy, 'dist/src/server/http.js') },
  };
}
const child = fork(new URL('./benchmark.mjs', import.meta.url), [dbPath, String(diagnostics)], childOptions);
const clients = [];
const interval = 3500;
const population = 32;
const duration = 30 * 60 * 1000;
/** Solicita al proceso servidor la medición de recursos de una fase. */
const sample = async (phase) => {
  const pending = once(child, 'message');
  const start = performance.now();
  child.send(mode === 'diagnostics' ? phase === 'after-clear' ? 'clear-labels' : 'gc-sample' : 'sample');
  const [value] = await pending;
  await emit({ type: 'resources', phase, ipcMs: performance.now() - start, ...value });
};
try {
  const [urls] = await once(child, 'message');
  for (const url of urls) {
    const client = new Client({ name: 'tracker-directed-benchmark', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(url)));
    clients.push(client);
  }
  const call = (entry, context, name, args) => clients[entry].callTool({
    name, arguments: args, _meta: entry ? { threadId: context } : { 'openai/session': context },
  });
  const ok = async (...args) => {
    const result = await call(...args);
    assert(!result.isError, JSON.stringify(result.structuredContent));
    return result.structuredContent;
  };
  const create = async (entry, context, selection = 0) => (await ok(entry, context, 'plan_create', {
    title: 'Plan sintético ' + selection, description: 'Datos aislados para mediciones.',
    objective: 'Medir solicitudes del panel.', operationId: randomUUID(),
    expectedSelectionRevision: selection, replaceUnfinished: true,
    activities: Array.from({ length: 4 }, (_, i) => ({ title: 'Actividad ' + i, description: 'Validar datos de prueba.' })),
  })).plan;
  const update = (plan) => ({ planId: plan.planId, expectedRevision: plan.revision, operationId: randomUUID(),
    changes: [{ type: 'rename_activity', activityId: plan.activities[0].activityId, title: 'Cambio ' + plan.revision }] });
  const argsFor = (plan, catalog, revision = plan.revision) => ({
    planId: plan.planId, view: 'panel', includePlans: catalog, knownRevision: revision,
  });
  const timed = async (entry, context, name, args, since = performance.now()) => {
    const start = performance.now();
    try {
      if (name === 'tools/list') {
        const result = await clients[entry].listTools();
        assert.equal(result.tools.length, 7);
        return { entry, context, name, startMs: start - since, ms: performance.now() - start, code: null };
      }
      const result = await call(entry, context, name, args);
      const body = result.structuredContent;
      return { entry, context, name, startMs: start - since, ms: performance.now() - start,
        code: result.isError ? body?.code ?? 'unknown_tool_error' : null,
        state: body?.result?.status, selectionRevision: body?.selectionRevision,
        activeId: body?.navigation?.plans.find(item => item.active)?.planId, bytes: Buffer.byteLength(JSON.stringify(body ?? null)) };
    } catch (error) {
      return { entry, context, name, startMs: start - since, ms: performance.now() - start, code: String(error), cause: error.cause?.code ?? error.cause?.message };
    }
  };
  console.log(output);
  await emit({ type: 'config', mode, duration, interval, population, version: process.version,
    diagnostics, profile: process.env.TRACKER_BENCHMARK_PROFILE,
    runtimeFingerprintAlgorithm: RUNTIME_FINGERPRINT_ALGORITHM, runtimeSha256,
    compiledOverride: Boolean(process.env.TRACKER_BENCHMARK_SERVER), commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), urls });
  if (mode === 'soak') {
    const plans = [];
    for (let entry = 0; entry < 2; entry++) {
      for (let i = 0; i < 32; i++) {
        const plan = await create(entry, 'load-' + entry, i);
        if (i === 31) plans.push(plan);
      }
    }
    await sample('pre-load');
    const start = performance.now();
    const end = start + duration;
    const consumers = Array.from({ length: population }, async (_, i) => {
      const entry = i % 2;
      let knownRevision = plans[entry].revision;
      await sleep(i * interval / population);
      while (performance.now() < end) {
        const plan = plans[entry];
        const result = await timed(entry, 'load-' + entry, 'plan_get', argsFor(plan, true, knownRevision), start);
        if (result.state === 'snapshot') knownRevision = plan.revision;
        await emit({ type: 'request', consumer: i, ...result });
        await sleep(Math.min(interval, Math.max(0, end - performance.now())));
      }
    });
    const writes = (async () => {
      for (let target = start + 30000; target < end; target += 30000) {
        await sleep(Math.max(0, target - performance.now()));
        for (let entry = 0; entry < 2; entry++) {
          const tick = performance.now();
          try {
            plans[entry] = (await ok(entry, 'load-' + entry, 'plan_update', update(plans[entry]))).plan;
            await emit({ type: 'write', entry, ms: performance.now() - tick, revision: plans[entry].revision });
          } catch (error) {
            await emit({ type: 'write', entry, ms: performance.now() - tick, code: String(error) });
          }
        }
      }
    })();
    for (let target = start + 10000; target < end; target += 10000) {
      await sleep(Math.max(0, target - performance.now()));
      await sample('load');
    }
    await Promise.all([...consumers, writes]);
    await sample('end-load');
    for (let i = 1; i <= 6; i++) {
      await sleep(10000);
      await sample('idle-' + i * 10);
    }
  }
  if (mode === 'policy') {
    let plan = await create(0, 'policy');
    await create(1, 'independent');
    // Libera el bloqueo externo a una hora fija aunque MCP ya haya rechazado la escritura.
    for (let repetition = 1; repetition <= 3; repetition++) {
      for (const holdMs of [120, 1000, 4200, 5600]) {
        const locker = new DatabaseSync(dbPath);
        try {
          locker.exec("BEGIN IMMEDIATE");
          const start = performance.now();
          const write = timed(0, 'policy', 'plan_update', update(plan), start);
          const probe = sleep(60).then(() => timed(1, 'independent', 'plan_get', {}, start));
          await sleep(holdMs);
          locker.exec("ROLLBACK");
          const releasedMs = performance.now() - start;
          const [result, independent] = await Promise.all([write, probe]);
          assert.equal(independent.code, null);
          assert([null, 'storage_busy'].includes(result.code));
          await emit({ type: 'policy', repetition, holdMs, releasedMs, independentMs: independent.ms, ...result });
          plan = (await ok(0, 'policy', 'plan_get', {})).result.plan;
        } finally { locker.close(); }
      }
    }
  }
  if (mode === 'contention') {
    let plan = await create(0, 'writer');
    await create(0, 'other-work');
    await create(1, 'other-codex');
    const probes = [
      [0, 'writer', 'plan_get'], [0, 'other-work', 'plan_get'], [1, 'other-codex', 'plan_get'],
      [0, 'liveness', 'tools/list'], [1, 'liveness', 'tools/list'],
    ];
    for (let repetition = 1; repetition <= 3; repetition++) {
      for (const [entry, context, name] of probes) await emit({ type: 'baseline', repetition,
        ...await timed(entry, context, name, {}) });
      await sample('before-lock');
      const locker = new DatabaseSync(dbPath);
      try {
        locker.exec('BEGIN IMMEDIATE');
        for (const [entry, context, name] of probes) await emit({ type: 'lock-only', repetition,
          ...await timed(entry, context, name, {}) });
        const start = performance.now();
        const pendingWrite = timed(0, 'writer', 'plan_update', update(plan), start);
        const pendingReads = [250, 1250, 3250].flatMap(delay => probes.map(async ([entry, context, name]) => {
          await sleep(delay);
          return { type: 'during', repetition, delay, ...await timed(entry, context, name, {}, start) };
        }));
        await sleep(500);
        const pendingSample = sample('during-lock');
        const rejected = await pendingWrite;
        assert.equal(rejected.code, 'storage_busy');
        await emit({ type: 'blocked-write', repetition, ...rejected });
        locker.exec('ROLLBACK');
        for (const result of await Promise.all(pendingReads)) await emit(result);
        await pendingSample;
      } finally { locker.close(); }
      for (const [entry, context, name] of probes) await emit({ type: 'after', repetition,
        ...await timed(entry, context, name, {}) });
      const expected = plan.revision + 1;
      const start = performance.now();
      plan = (await ok(0, 'writer', 'plan_update', update(plan))).plan;
      assert.equal(plan.revision, expected);
      await emit({ type: 'recovered-write', repetition, revision: plan.revision, ms: performance.now() - start });
      await sleep(1000);
      await sample('after-unlock');
    }
  }
  if (mode === 'diagnostics') {
    await sample('context-0');
    let previous = 0;
    for (const target of [128, 512, 2048, 8192]) {
      while (previous < target) {
        const end = Math.min(target, previous + 32);
        await Promise.all(Array.from({ length: end - previous }, (_, i) =>
          ok(0, 'labels-' + (previous + i), 'plan_get', {})));
        previous = end;
      }
      await sleep(500);
      await sample('context-' + target);
    }
    await sample('before-clear');
    await sample('after-clear');
  }
  if (mode === 'polling') {
    // Rota condiciones entre rondas para distribuir efectos de posición.
    const conditions = [false, true].flatMap(catalog => [false, true].flatMap(stale =>
      [false, true].map(changed => ({ catalog, stale, changed }))));
    for (const count of [32, 128]) {
      const context = 'poll-' + count;
      let plan;
      for (let i = 0; i < count; i++) plan = await create(0, context, i);
      plan = (await ok(0, context, 'plan_update', update(plan))).plan;
      for (let round = 0; round < 4; round++) {
        for (let index = 0; index < conditions.length; index++) {
          const condition = conditions[(index + round * 3) % conditions.length];
          const current = await ok(0, context, 'plan_get', { view: 'panel', includePlans: true });
          let active = current.navigation.plans.find(x => x.active).planId;
          if (condition.changed) {
            const alternate = current.navigation.plans.find(x => !x.active);
            await ok(0, context, 'plan_activate', {
              planId: alternate.planId, expectedSelectionRevision: current.navigation.selectionRevision,
              operationId: randomUUID(), replaceUnfinished: true,
            });
            assert.notEqual(alternate.planId, active);
            active = alternate.planId;
          } else {
            // Mantiene el ritmo sin modificar el catálogo.
            await ok(0, context, 'plan_get', {});
          }
          const args = argsFor(plan, condition.catalog, condition.stale ? plan.revision - 1 : plan.revision);
          for (const response of await Promise.all(Array.from({ length: 8 },
            () => timed(0, context, 'plan_get', args)))) {
            assert.equal(response.code, null);
            assert.equal(response.state, condition.stale ? 'snapshot' : 'unchanged');
            if (condition.catalog) assert.equal(response.activeId, active);
            await emit({ type: 'poll', count, round, ...condition, ...response });
          }
          await sleep(interval);
        }
      }
      const firstPage = await ok(0, context, 'plan_list', { limit: 10 });
      assert(firstPage.nextCursor);
      for (let round = 0; round < 4; round++) {
        for (const page of (round % 2 ? [2, 1] : [1, 2])) {
          const args = { limit: 10, ...(page === 2 && { cursor: firstPage.nextCursor }) };
          for (const result of await Promise.all(Array.from({ length: 8 }, () =>
            timed(0, context, 'plan_list', args)))) {
            assert.equal(result.code, null);
            await emit({ type: 'list', count, page, round, ...result });
          }
          await sleep(interval);
        }
      }
    }
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    await emit({ type: 'complete', revisions: db.prepare('SELECT COUNT(*) AS n FROM plan_revisions').get().n });
  } finally { db.close(); }
  await writeFile(join(dir, 'complete'), '');
} finally {
  await Promise.all(clients.map(client => client.close()));
  if (child.connected) child.send('close');
}
