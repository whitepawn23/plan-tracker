/**
 * Generador de benchmarks MCP de referencia: levanta dos entradas locales,
 * ejecuta escenarios sintéticos y guarda muestras reproducibles bajo `dist`.
 */
import assert from 'node:assert/strict';
import { fork, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, mkdir, writeFile, mkdtemp, stat } from 'node:fs/promises';
import os from 'node:os';
import { join, resolve } from 'node:path';
import { performance, monitorEventLoopDelay } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { pathToFileURL } from 'node:url';

const html = await readFile(new URL('../../dist/panel.html', import.meta.url), 'utf8');
if (process.send) {
  const instrumented = process.env.TRACKER_BENCHMARK_SERVER;
  const { startHttpServer } = await import(instrumented
    ? pathToFileURL(instrumented).href
    : '../../dist/src/server/http.js');
  const loop = monitorEventLoopDelay({ resolution: 20 });
  loop.enable();
  const server = await startHttpServer(html, {
    dbPath: process.argv[2], workPort: 0, codexPort: 0,
    log: process.argv[3] === 'true' ? () => {} : undefined,
  });
  let cpu = process.cpuUsage();
  let elu = performance.eventLoopUtilization();
  process.send([String(server.workUrl), String(server.codexUrl)]);
  process.on('message', async (message) => {
    if (message === 'close') {
      await server.close();
      process.disconnect();
      return;
    }
    if (message === 'clear-labels') {
      for (const labels of globalThis.benchmarkLabelMaps ?? []) labels.clear();
    }
    if (message === 'gc-sample' || message === 'clear-labels') {
      globalThis.gc();
      globalThis.gc();
    }
    const maps = globalThis.benchmarkLabelMaps ?? (globalThis.gc ? [] : undefined);
    const labels = maps?.map(map => {
      let asciiBytes = 0;
      for (const [key, value] of map) asciiBytes += Buffer.byteLength(key) + Buffer.byteLength(value);
      return { entries: map.size, asciiBytes };
    });
    const now = process.cpuUsage();
    const nextElu = performance.eventLoopUtilization();
    process.send({
      labels, ...process.memoryUsage(), cpuMs: (now.user + now.system - cpu.user - cpu.system) / 1000,
      elu: performance.eventLoopUtilization(nextElu, elu).utilization,
      loopP99Ms: loop.percentile(99) / 1e6, loopMaxMs: loop.max / 1e6, resources: process.getActiveResourcesInfo(),
    });
    cpu = now;
    elu = nextElu;
    loop.reset();
  });
} else {
  const seconds = Number(process.argv[2] ?? 60);
  assert(Number.isInteger(seconds) && seconds >= 10);
  const diagnostics = process.argv.includes('--diagnostics');
  await mkdir('dist', { recursive: true });
  const dir = await mkdtemp(resolve('dist/bench-'));
  const dbPath = join(dir, 'synthetic.sqlite');
  const child = fork(new URL(import.meta.url), [dbPath, String(diagnostics)]);
  const clients = [];
  const results = { commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), node: process.version, os: os.version(), cpu: os.cpus()[0].model, cores: os.cpus().length,
    ram: os.totalmem(), seconds, diagnostics, samples: [], rows: [] };
  /** Toma una muestra IPC de recursos en el hijo servidor sin interferir con tráfico. */
  const sample = async (phase) => {
    const received = once(child, 'message');
    child.send('sample');
    const [data] = await received;
    results.samples.push({ phase, time: Date.now(), ...data });
  };
  try {
    const [urls] = await once(child, 'message');
    for (const url of urls) {
      const client = new Client({ name: 'software-benchmark', version: '1.0.0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(url)));
      clients.push(client);
    }
    const call = (tool, args, context = 'main', entry = 0) => clients[entry].callTool({
      name: tool, arguments: args, _meta: entry ? { threadId: context } : { 'openai/session': context },
    });
    const ok = async (...args) => {
      const response = await call(...args);
      assert(!response.isError, JSON.stringify(response.structuredContent));
      return response.structuredContent;
    };
    const activity = (i) => ({ title: 'Actividad ' + i, description: 'Evaluar un requisito sintético.' });
    const create = (context, count = 4, selection, entry = 0, children = 0) => ok('plan_create', {
      title: 'Plan sintético', description: 'Medir el ciclo de vida del plan.', objective: 'Medir el software.',
      activities: Array.from({ length: count }, (_, i) => ({
        ...activity(i), ...(children ? { subactivities: Array.from({ length: children }, (_, j) => activity(j)) } : {}),
      })),
      operationId: randomUUID(), expectedSelectionRevision: selection, replaceUnfinished: true,
    }, context, entry);
    const args = (plan, title) => ({ planId: plan.planId, expectedRevision: plan.revision,
      operationId: randomUUID(), changes: [{ type: 'rename_activity', activityId: plan.activities[0].activityId, title }] });
    /** Mide latencias y bytes de un escenario tras calentamiento y repeticiones. */
    const measure = async (name, work, count = 60, concurrency = 1) => {
      for (let j = 0; j < 5; j++) await work(j);
      for (let rep = 1; rep <= 3; rep++) {
        const times = [];
        let bytes = 0;
        const start = performance.now();
        await Promise.all(Array.from({ length: concurrency }, async (_, lane) => {
          for (let i = lane; i < count; i += concurrency) {
            const then = performance.now();
            const result = await work(i);
            times.push(performance.now() - then);
            bytes += Buffer.byteLength(JSON.stringify(result));
          }
        }));
        const elapsedMs = performance.now() - start;
        times.sort((a, b) => a - b);
        const p = (q) => times[Math.ceil(q * times.length) - 1];
        results.rows.push({ name, rep, count, concurrency, elapsedMs,
          p50: p(.5), p95: p(.95), p99: p(.99), rate: count * 1000 / elapsedMs, bytes: bytes / count, errors: 0 });
      }
    };
    let selection = 0;
    let plan;
    let first;
    for (const target of [1, 32, 128]) {
      while (selection < target) {
        plan = (await create('main', 4, selection)).plan;
        first ??= plan;
        selection++;
      }
      await measure('list-' + target, () => ok('plan_list', { limit: 10 }));
      await measure('unchanged-' + target, () => ok('plan_get', { knownRevision: plan.revision }));
      await measure('poll-' + target, () => ok('plan_get', {
        knownRevision: plan.revision, view: 'panel', includePlans: true,
      }), 96, 8);
    }
    const page = await ok('plan_list', { limit: 10 });
    await measure('list-page-2', () => ok('plan_list', { limit: 10, cursor: page.nextCursor }));
    await measure('activate', async () => ok('plan_activate', {
      planId: selection % 2 ? plan.planId : first.planId, expectedSelectionRevision: selection++,
      operationId: randomUUID(), replaceUnfinished: true,
    }), 20);
    await measure('create', (i) => create('create-' + i + '-' + randomUUID()), 20);
    for (const [roots, children] of [[4, 0], [20, 4], [20, 20]]) {
      const key = 'size-' + roots + '-' + children;
      const { plan: sized } = await create(key, roots, undefined, 0, children);
      await measure(key, () => ok('plan_get', { planId: sized.planId }, key), 30);
    }
    await measure('panel-resource', async () => {
      return clients[0].readResource({ uri: 'ui://agent-plan-tracker/v4/panel.html' });
    }, 20);
    await measure('panel-tool', () => ok('plan_panel', {}, 'main'), 30);
    let work = (await create('writes')).plan;
    let codex = (await create('writes', 4, undefined, 1)).plan;
    for (const [tag, target] of [['short', 1], ['long', 256]]) {
      while (work.revision < target) {
        work = (await ok('plan_update', args(work, 'Revisión ' + work.revision), 'writes')).plan;
      }
      await measure('history-' + tag, () => ok('plan_history', { limit: 20 }, 'writes'));
    }
    await measure('update-two-entries', async () => {
      const updated = await Promise.all([
        ok('plan_update', args(work, 'Work ' + work.revision), 'writes'),
        ok('plan_update', args(codex, 'Codex ' + codex.revision), 'writes', 1),
      ]);
      [work, codex] = updated.map((x) => x.plan);
      return updated;
    }, 30);
    const request = args(work, 'Conflicto controlado');
    const [a, b] = await Promise.all([
      call('plan_update', request, 'writes'),
      call('plan_update', { ...request, operationId: randomUUID() }, 'writes'),
    ]);
    assert.equal([a, b].filter((x) => x.structuredContent?.code === 'revision_conflict').length, 1);
    const winning = a.isError ? b : a;
    const current = winning.structuredContent.plan;
    if (!a.isError) assert.deepEqual(await ok('plan_update', request, 'writes'), winning.structuredContent);
    else {
      const replay = args(current, 'Reintento controlado');
      const original = await ok('plan_update', replay, 'writes');
      assert.deepEqual(await ok('plan_update', replay, 'writes'), original);
    }
    results.revisionConflict = 1;
    const locker = new DatabaseSync(dbPath);
    try {
      locker.exec('BEGIN IMMEDIATE');
      const start = performance.now();
      const target = (await ok('plan_get', {}, 'writes')).result.plan;
      const rejected = await call('plan_update', args(target, 'Contención'), 'writes');
      assert.equal(rejected.structuredContent.code, 'storage_busy');
      results.busyMs = performance.now() - start;
    } finally {
      locker.exec('ROLLBACK');
      locker.close();
    }
    for (const target of [128, 512, 2048]) {
      const previous = results.contexts ?? 0;
      for (let i = previous; i < target; i++) await ok('plan_get', {}, 'diagnostic-' + i);
      results.contexts = target;
      await sample('context-' + target);
    }
    for (const concurrency of [1, 8, 32]) await measure('parallel-read', () => ok('plan_get', {}, 'main'), 96, concurrency);
    await sample('before-load');
    const deadline = performance.now() + seconds * 1000;
    let calls = 0;
    while (performance.now() < deadline) {
      const start = performance.now();
      await Promise.all(Array.from({ length: 32 }, () => ok('plan_get', {
        knownRevision: plan.revision, view: 'panel', includePlans: true,
      }, 'main')));
      calls += 32;
      await sample('sustained');
      await sleep(Math.max(0, 1000 - (performance.now() - start)));
    }
    results.sustainedCalls = calls;
    await sleep(10000);
    await sample('idle-10s');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const scalar = (sql) => Object.values(db.prepare(sql).get())[0];
      assert.equal(scalar('PRAGMA integrity_check'), 'ok');
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
      assert.equal(scalar('PRAGMA user_version'), 2);
      assert.equal(scalar('SELECT COUNT(*) FROM (SELECT plan_id FROM plan_revisions GROUP BY plan_id HAVING COUNT(*) <> MAX(revision))'), 0);
      results.sqlite = { plans: scalar('SELECT COUNT(*) FROM plans'), revisions: scalar('SELECT COUNT(*) FROM plan_revisions'),
        selections: scalar('SELECT COUNT(*) FROM plan_selections') };
      for (const suffix of ['', '-wal', '-shm', '-journal']) {
        results.sqlite['bytes' + suffix] = await stat(dbPath + suffix).then((x) => x.size, (e) => {
          if (e.code === 'ENOENT') return 0;
          throw e;
        });
      }
    } finally { db.close(); }
    await writeFile(join(dir, 'results.json'), JSON.stringify(results, null, 2));
    console.log(join(dir, 'results.json'));
  } finally {
    await Promise.all(clients.map((client) => client.close()));
    if (child.connected) child.send('close');
  }
}
