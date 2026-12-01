/** Reconstruye CSV y agregados desde evidencia guardada, sin invocar el modelo. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const dir = resolve(process.argv[2] ?? '');
assert(process.argv[2], 'Uso: node scripts/benchmarks/benchmark-ai-cli-summary.mjs <corrida> [--review]');
/** Lee un artefacto UTF-8 de la corrida seleccionada. */
const read = async (name) => readFile(join(dir, name), 'utf8');
/** Lee y decodifica el artefacto JSON indicado. */
const json = async (name) => JSON.parse(await read(name));
/** Lee un archivo JSONL y decodifica cada registro. */
const ndjson = async (name) => (await read(name)).trim().split(/\r?\n/).map((line) => JSON.parse(line));
/** Sobrescribe un agregado JSON reproducible en el directorio de resultados. */
const save = (name, value) => writeFile(join(dir, name), JSON.stringify(value, null, 2) + '\n');
/** Escribe filas CSV con unión de columnas y escape de comillas. */
const csv = async (name, rows) => {
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  const cell = (val) => val === null || val === undefined ? '' : '"' + String(val).replaceAll('"', '""') + '"';
  await writeFile(join(dir, name), [
    columns.join(','), ...rows.map((row) => columns.map((key) => cell(row[key])).join(',')),
  ].join('\n') + '\n');
};
const { schedule } = await json('manifest.json');
const turns = await ndjson('turns.ndjson');
/** Deriva un identificador de revisión no reversible para asignación ciega. */
const reviewKey = (runId) => createHash('sha256').update('review-8.6/' + runId).digest('hex').slice(0, 10);
const cases = schedule.map((task) => ({
  ...task, reviewId: reviewKey(task.runId), turns: turns.filter((turn) => turn.runId === task.runId),
}));
if (process.argv[3] === '--review') {
  const review = cases.filter((task) => task.turns.length === task.prompts.length)
    .map(({ reviewId, scenario, turns }) => ({ reviewId, scenario, answers: turns.map(({ answer }) => answer) }));
  await save('quality-review.json', review.sort((a, b) => a.reviewId.localeCompare(b.reviewId)));
  process.exit(0);
}

const metrics = ['input', 'cachedInput', 'uncachedInput', 'output', 'total', 'reasoningOutput', 'cacheWriteInput'];
/** Acepta exclusivamente valores finitos en sumas y contrastes numéricos. */
const isFiniteNumber = (x) => typeof x === 'number' && Number.isFinite(x);
if (process.argv[3] === '--resume-evidence') {
  const home = process.env.CODEX_HOME ?? join(homedir(), '.codex');
  const candidates = new Set();
  for (const { startedAt } of turns.filter((turn) => turn.runId.startsWith('S5') && turn.turn === 1)) {
    const day = new Date(startedAt);
    for (const offset of [-1, 0, 1]) {
      const date = new Date(day.getTime() + offset * 86_400_000).toISOString().slice(0, 10);
      candidates.add(join(home, 'sessions', ...date.split('-')));
    }
  }
  const files = [];
  for (const folder of candidates) {
    const entries = await readdir(folder).catch((error) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const name of entries.filter((name) => name.startsWith('rollout-') && name.endsWith('.jsonl'))) {
      const path = join(folder, name);
      files.push({ path, birth: (await stat(path)).birthtimeMs });
    }
  }
  const asUsage = (raw) => {
    if (!raw) return null;
    const { input_tokens: input, cached_input_tokens: cachedInput, output_tokens: output } = raw;
    if (![input, cachedInput, output].every(Number.isSafeInteger)) return null;
    return { input, cachedInput, uncachedInput: input - cachedInput, output, total: input + output,
      reasoningOutput: raw.reasoning_output_tokens ?? null, cacheWriteInput: raw.cache_write_input_tokens ?? null };
  };
  const same = (a, b) => Boolean(a && b && metrics.slice(0, 5).every((key) => a[key] === b[key]));
  const difference = (after, before) => after && before && Object.fromEntries(metrics.map((key) =>
    [key, after[key] === null || before[key] === null ? null : after[key] - before[key]]));
  const evidence = [];
  for (const task of cases.filter((task) => task.scenario === 'S5')) {
    const [first, second] = task.turns;
    const evidenceRow = { runId: task.runId, turnUsage: null, counter: 'unavailable' };
    evidence.push(evidenceRow);
    if (second?.status !== 'completed' || !first?.usage || !second.usage) continue;
    const boundaries = task.turns.map((turn) => ({
      start: Date.parse(turn.startedAt),
      end: Date.parse(turn.startedAt) + turn.elapsedMs + 5,
    }));
    const matches = [];
    for (const file of files.filter(({ birth }) => birth >= boundaries[0].start - 100 && birth <= boundaries[0].end)) {
      const input = createReadStream(file.path, { encoding: 'utf8' });
      let valid = false;
      const tokenCounts = [];
      try {
        for await (const line of createInterface({ input })) {
          const event = JSON.parse(line);
          if (!valid) {
            const project = event.type === 'session_meta' && event.payload?.cwd;
            valid = typeof project === 'string' && dirname(project).startsWith(join(tmpdir(), 'tracker-ai-cli-')) &&
              project === join(dirname(project), 'project');
            if (!valid) break;
          }
          if (event.type === 'event_msg' && event.payload?.type === 'token_count' && event.payload.info) {
            tokenCounts.push({ at: Date.parse(event.timestamp),
              total: asUsage(event.payload.info.total_token_usage), last: asUsage(event.payload.info.last_token_usage) });
          }
        }
      } finally { input.destroy(); }
      const values = boundaries.map(({ start, end }) => tokenCounts.filter((token) => token.at >= start && token.at <= end));
      const [start, end] = values.map((points) => points.at(-1)?.total);
      if (same(start, first.usage) && end) matches.push({ values, start, end });
    }
    if (matches.length !== 1) continue;
    const [{ values, start, end }] = matches;
    let previous = start;
    const requests = [];
    for (const point of values[1]) {
      if (same(point.total, previous)) continue;
      if (point.last) requests.push(point.last);
      previous = point.total;
    }
    const marginal = Object.fromEntries(metrics.map((key) => [key, sum(requests, key)]));
    const delta = difference(end, start);
    if (same(second.usage, end) && same(delta, marginal)) {
      Object.assign(evidenceRow, { counter: 'thread-cumulative', turnUsage: delta });
    } else if (same(second.usage, marginal)) {
      Object.assign(evidenceRow, { counter: 'turn-only', turnUsage: second.usage });
    }
    evidenceRow.distinctResumeSamples = requests.length;
  }
  await save('resume-usage.json', evidence);
  process.exit(0);
}
assert.equal(turns.length, 39);
assert(await json('completed.json'));
assert.equal(cases.length, 30);
for (const task of cases) {
  assert.deepEqual(task.turns.map(({ turn }) => turn), task.prompts.map((_, index) => index + 1));
}
const ratings = await json('quality-ratings.json');
const calibration = await json('resume-usage.json');
const calibrationByRun = new Map(calibration.map((row) => [row.runId, row]));
const goodOutcomes = new Set(['accepted', 'replayed', 'read', 'selected', 'snapshot', 'unbound', 'no_active', 'unchanged']);
/** Suma solo mediciones numéricas válidas del campo indicado. */
function sum(rows, key) {
  return rows.length > 0 && rows.every((row) => isFiniteNumber(row[key]))
    ? rows.reduce((total, row) => total + row[key], 0) : null;
}

const tasks = [];
const turnRows = [];
const callRows = [];
for (const task of cases) {
  const { runId, blockId, scenario, position, condition, reviewId } = task;
  const ids = { runId, blockId, scenario, position, condition };
  const scores = ratings[reviewId];
  assert.equal(scores?.length, task.turns.length, `Falta evaluación de ${reviewId}`);
  const allRevisions = task.turns.flatMap((turn) => turn.revisions);
  const activated = allRevisions.length > 0 || task.turns.some((turn) =>
    turn.calls.some((call) => call.tracker && call.tool === 'plan_activate' && call.outcome === 'selected'));
  const activePlans = new Set(allRevisions.map((revision) => revision.plan));
  const previousReads = new Set();
  const taskTurns = [];
  for (const [index, turn] of task.turns.entries()) {
    const idsForTurn = { ...ids, turn: index + 1 };
    const traceCalls = turn.calls.map((call, i) => {
      const bad = call.responseError || (call.outcome !== null && !goodOutcomes.has(call.outcome));
      const readKey = `${call.tool}/${call.outcome}/${call.revision ?? ''}`;
      let classification = 'unclassified';
      if (bad) classification = 'failed';
      else if (call.tracker && call.outcome) {
        if (call.outcome === 'accepted' || call.outcome === 'selected') {
          previousReads.clear();
          classification = 'useful';
        } else if (call.outcome === 'replayed' || previousReads.has(readKey)) classification = 'redundant';
        else classification = 'useful';
        previousReads.add(readKey);
      }
      return { ...idsForTurn, index: i + 1, ...call, classification };
    });
    previousReads.clear();
    const usage = index === 1 ? calibrationByRun.get(runId)?.turnUsage : turn.usage;
    const grade = scores[index];
    assert(grade === null || (typeof grade === 'string' && /^[01]{4}$/.test(grade)));
    const quality = grade === null ? null : [...grade].filter((bit) => bit === '1').length * 25;
    const tracker = traceCalls.filter((call) => call.tracker);
    const row = {
      ...idsForTurn, status: turn.status, elapsedMs: turn.elapsedMs ?? null,
      ...Object.fromEntries(metrics.map((key) => [key, usage?.[key] ?? null])),
      usageSource: usage ? (index === 1 ? 'calibrated-resume' : 'turn.completed.usage') : 'unavailable',
      rubric: grade, quality, trackerCalls: tracker.length,
      useful: tracker.filter((call) => call.classification === 'useful').length,
      redundant: tracker.filter((call) => call.classification === 'redundant').length,
      failed: tracker.filter((call) => call.classification === 'failed').length,
      unclassified: tracker.filter((call) => call.classification === 'unclassified').length,
      panelEvents: turn.unmatchedServerEvents?.filter((event) => event.source === 'panel').length ?? 0,
      observedNativePlanItems: turn.observedNativePlanItems ?? null,
      newRevisions: turn.revisions.length, errors: turn.errors.join('|'),
    };
    callRows.push(...traceCalls);
    taskTurns.push(row);
    turnRows.push(row);
  }
  const [firstPlan, secondPlan] = task.turns.map((row) => row.revisions.at(-1));
  const continuedPlan = firstPlan && secondPlan ? firstPlan.plan === secondPlan.plan : null;
  const priorIdsPreserved = continuedPlan
    ? firstPlan.activities.every((activity) => secondPlan.activities.some((next) => next.id === activity.id))
    : null;
  const priorCompletedStatesPreserved = continuedPlan
    ? firstPlan.activities.filter((activity) => activity.status === 'completed')
      .every((activity) => secondPlan.activities.some((next) => next.id === activity.id && next.status === 'completed'))
    : null;
  const expectedActivation = condition === 'C';
  const trackerCalls = sum(taskTurns, 'trackerCalls');
  const activation = condition === 'A' ? null
    : expectedActivation ? (activated ? 'TP' : 'FN') : (activated ? 'FP' : 'TN');
  tasks.push({
    ...ids, reviewId, status: taskTurns.every((turn) => turn.status === 'completed') ? 'completed' : 'incomplete',
    turns: taskTurns.length, elapsedMs: sum(taskTurns, 'elapsedMs'),
    ...Object.fromEntries(metrics.map((key) => [key, sum(taskTurns, key)])),
    quality: taskTurns.some((turn) => turn.quality === null) ? null : Math.min(...taskTurns.map((turn) => turn.quality)),
    resumeQuality: taskTurns[1]?.quality ?? null, expectedActivation, activated, activation,
    unintendedTrackerCall: !expectedActivation && trackerCalls > 0,
    trackerCalls, useful: sum(taskTurns, 'useful'), redundant: sum(taskTurns, 'redundant'),
    failed: sum(taskTurns, 'failed'), unclassified: sum(taskTurns, 'unclassified'),
    observedNativePlanItems: sum(taskTurns, 'observedNativePlanItems'),
    revisions: allRevisions.length, plans: activePlans.size,
    continuedPlan, priorIdsPreserved, priorCompletedStatesPreserved,
    firstTurnProgress: firstPlan?.progressPercent ?? null,
    firstTurnPending: firstPlan?.activities.filter((activity) => activity.status === 'pending').length ?? null,
    errors: taskTurns.map((turn) => turn.errors).filter(Boolean).join('|'),
  });
}

const paired = [];
const contrastMetrics = [...metrics, 'elapsedMs', 'quality', 'trackerCalls'];
for (const [scope, rows] of [['task', tasks], ['resume', turnRows.filter((row) => row.turn === 2)]]) {
  for (const blockId of new Set(rows.map((row) => row.blockId))) {
    const block = rows.filter((row) => row.blockId === blockId);
    for (const [base, variant] of [['A', 'B'], ['B', 'C'], ['A', 'C']]) {
      const before = block.find((row) => row.condition === base);
      const after = block.find((row) => row.condition === variant);
      if (!before || !after) continue;
      for (const metric of contrastMetrics) {
        const a = before[metric];
        const b = after[metric];
        const difference = isFiniteNumber(a) && isFiniteNumber(b) &&
          before.status === 'completed' && after.status === 'completed' ? b - a : null;
        paired.push({ scope, scenario: before.scenario, blockId, contrast: `${variant}-${base}`, metric,
          basePosition: before.position, variantPosition: after.position, base: a, variant: b,
          difference, relativePercent: difference !== null && a !== 0 ? 100 * difference / a : null });
      }
    }
  }
}

/** Resume una muestra numérica con mediana, rango e IQR reproducibles. */
function describe(values) {
  const sorted = values.filter(isFiniteNumber).sort((a, b) => a - b);
  const quantile = (fraction) => {
    const index = fraction * (sorted.length - 1);
    const j = Math.floor(index);
    return sorted[j] + (sorted[Math.ceil(index)] - sorted[j]) * (index - j);
  };
  return sorted.length ? {
    n: sorted.length, min: sorted[0], median: quantile(0.5), max: sorted.at(-1), iqr: quantile(0.75) - quantile(0.25),
  } : { n: 0, min: null, median: null, max: null, iqr: null };
}
const groups = new Map();
for (const row of paired) {
  const { scope, scenario, contrast, metric } = row;
  const key = [scope, scenario, contrast, metric].join('/');
  if (!groups.has(key)) groups.set(key, { scope, scenario, contrast, metric, rows: [] });
  groups.get(key).rows.push(row);
}
const contrasts = [...groups.values()].map(({ rows, ...key }) => ({
  ...key, ...describe(rows.map((row) => row.difference)),
  ...Object.fromEntries(Object.entries(describe(rows.map((row) => row.relativePercent)))
    .map(([field, value]) => [`relative_${field}`, value])),
}));
const conditions = [];
for (const scenario of new Set(tasks.map((task) => task.scenario))) {
  for (const condition of ['A', 'B', 'C']) {
    const rows = tasks.filter((task) => task.scenario === scenario && task.condition === condition);
    if (rows.length) conditions.push({ scenario, condition, n: rows.length,
      ...Object.fromEntries(contrastMetrics.map((metric) => [metric, describe(rows.map((row) => row[metric]))])) });
  }
}
const primary = contrasts.filter(({ scenario, metric }) =>
  ['S3', 'S5'].includes(scenario) && ['total', 'elapsedMs', 'quality'].includes(metric));
const expansionSignals = primary.flatMap((row) => {
  const { scope, scenario, contrast, metric, n } = row;
  if (n === 0) return [{ scope, scenario, contrast, metric, reason: 'metric-unavailable' }];
  if (n < 3) return [{ scope, scenario, contrast, metric, reason: 'incomplete-coverage' }];
  const mixed = metric === 'quality' ? row.min <= -25 && row.max >= 25
    : row.relative_min !== null && row.relative_min <= -10 && row.relative_max >= 10;
  return mixed ? [{ scope, scenario, contrast, metric, reason: 'opposite-practical-effects' }] : [];
});
const activation = Object.fromEntries(['TP', 'TN', 'FP', 'FN'].map((value) =>
  [value, tasks.filter((task) => task.activation === value).length]));
const followUps = tasks.filter((task) => task.scenario === 'S5' && task.condition === 'C');
const continuity = Object.fromEntries(['continuedPlan', 'priorIdsPreserved', 'priorCompletedStatesPreserved'].map((key) =>
  [key, { observed: followUps.filter((task) => task[key] === true).length, planned: followUps.length }]));
await Promise.all([
  csv('tasks.csv', tasks), csv('turns.csv', turnRows), csv('calls.csv', callRows),
  csv('paired.csv', paired), csv('contrasts.csv', contrasts), save('summary.json', {
    taskCount: tasks.length, turnCount: turns.length, completedTasks: tasks.filter((task) => task.status === 'completed').length,
    total: sum(turnRows, 'total'), elapsedMs: sum(turnRows, 'elapsedMs'), trackerCalls: sum(tasks, 'trackerCalls'),
    usage: Object.fromEntries(metrics.map((metric) => [metric, sum(turnRows, metric)])),
    activation, continuity, turnErrors: turnRows.filter((turn) => turn.errors).length,
    classifiedCalls: Object.fromEntries(['useful', 'redundant', 'failed', 'unclassified'].map((key) => [key, sum(tasks, key)])),
    conditions, contrasts, expansionSignals,
    tasks: tasks.map(({ runId, quality, activation, errors }) => ({ runId, quality, activation, errors })),
  }),
]);
