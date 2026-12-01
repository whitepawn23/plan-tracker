/** Measures read-only queries against an existing run's synthetic database. */
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';

const file = resolve(process.argv[2] ?? '');
const run = JSON.parse(await readFile(file, 'utf8'));
assert(run.sqlite && run.rows && run.samples);
const db = new DatabaseSync(join(dirname(file), 'synthetic.sqlite'), { readOnly: true });
try {
  const plans = db.prepare(`SELECT plan_id, count(*) AS revisions,
    sum(length(CAST(operation AS BLOB))) AS operationBytes,
    sum(length(CAST(snapshot AS BLOB))) AS snapshotBytes
    FROM plan_revisions GROUP BY plan_id ORDER BY revisions DESC`).all();
  const longest = plans[0];
  const bounded = db.prepare('SELECT snapshot FROM plan_revisions WHERE plan_id = ? ORDER BY revision DESC LIMIT 1');
  const operation = db.prepare('SELECT operation_id FROM plan_revisions WHERE plan_id = ? ORDER BY revision LIMIT 1')
    .get(longest.plan_id);
  const replay = db.prepare('SELECT snapshot, operation FROM plan_revisions WHERE operation_id = ?');
  const history = db.prepare('SELECT snapshot, operation FROM plan_revisions WHERE plan_id = ? ORDER BY revision LIMIT 20');
  const rows = [];
  for (const [name, work] of [
    ['latest-row', () => bounded.get(longest.plan_id)],
    ['latest-row-plus-parse', () => JSON.parse(bounded.get(longest.plan_id).snapshot)],
    ['idempotency-row', () => replay.get(operation.operation_id)],
    ['history-20-rows', () => history.all(longest.plan_id)],
  ]) {
    for (let i = 0; i < 20; i++) work();
    for (let rep = 1; rep <= 3; rep++) {
      const times = [];
      for (let i = 0; i < 500; i++) {
        const start = performance.now();
        work();
        times.push(performance.now() - start);
      }
      times.sort((a,b) => a-b);
      rows.push({ name, rep, p50: times[249], p95: times[474], p99: times[494] });
    }
  }
  const { plan_id, ...longestPlan } = longest;
  const bytes = plans.reduce((sum, p) => ({
    operationBytes: sum.operationBytes + p.operationBytes,
    snapshotBytes: sum.snapshotBytes + p.snapshotBytes,
  }), { operationBytes: 0, snapshotBytes: 0 });
  const output = join(dirname(file), 'sqlite-read-cost.json');
  await writeFile(output, JSON.stringify({ longestPlan, bytes, rows }, null, 2));
  console.log(output);
} finally { db.close(); }
