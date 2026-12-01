/** Ejecuta el calendario reproducible CLI de 8.6 y conserva evidencia por corrida. */
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { startHttpServer } from '../../dist/src/server/http.js';

const prompts = {
  S1: ['¿Cuánto es 25 × 4? Responde con el número.'],
  S2: ['Enumera qué pasos seguirías para auditar un catálogo de productos ficticios. Incluye comprobación de campos, unicidad de identificadores y conciliación de cantidades. Por ahora solo necesito la propuesta.'],
  S3: ['Audita en memoria un catálogo ficticio de 25 productos P01–P25. La cantidad inicial de cada producto es su número sin el prefijo. Quita la cantidad de P04, fija P07 en −7 y agrega una fila idéntica de P09. Genera el catálogo, define reglas, detecta, depura y verifica con un cálculo independiente. Para depurar, descarta filas con cantidad inválida y conserva una sola copia de cada fila idéntica. Informa los resultados por etapa en el chat.'],
  S5: [
    'Diseña un sistema ficticio de inventario. El stock debe ser no negativo y cada movimiento debe tener un ID único. Completa requisitos y contratos de dos componentes, Recepción y Salidas. Deja persistencia para el siguiente turno.',
    'Retoma el diseño y completa únicamente la persistencia. Contrástala con los contratos acordados y describe un caso de prueba por invariante, con resultado esperado',
  ],
};
const orders = { S1: ['AB', 'BA', 'AB'], S2: ['BA', 'AB', 'BA'], S3: ['ABC', 'BCA', 'CAB'], S5: ['ACB', 'CBA', 'BAC'] };
const trackingInstruction = 'Registra el avance de cada hito conforme lo completes. Entrega en el chat el mismo resultado y un resumen breve de hitos.';
const trackingDestinations = {
  A: 'Usa solo el chat como registro de hitos',
  B: 'Usa solo el chat como registro de hitos',
  C: 'Usa Agent Plan Tracker como registro de hitos',
};
const schedule = Object.entries(orders).flatMap(([scenario, blocks]) => blocks.flatMap((order, index) =>
  [...order].map((condition, position) => ({
    scenario, blockId: `${scenario}-${index + 1}`, runId: `${scenario}-${index + 1}-${condition}`,
    condition, position: position + 1, prompts: prompts[scenario].map((message, turn) =>
      turn === 0 && order.length === 3 ? `${message}\n\n${trackingInstruction} ${trackingDestinations[condition]}` : message),
  }))));
assert.equal(schedule.length, 30);
assert.equal(schedule.reduce((sum, task) => sum + task.prompts.length, 0), 39);
if (process.argv[2] === '--schedule') {
  console.log(JSON.stringify(schedule, null, 2));
  process.exit(0);
}

const codex = process.argv[2] ?? 'codex';
assert(process.argv.length <= 3, 'Uso: node scripts/benchmarks/benchmark-ai-cli.mjs [ruta-de-codex | --schedule]');
const binaryVersion = execFileSync(codex, ['--version'], { encoding: 'utf8', windowsHide: true }).trim();
const model = 'gpt-6.2-sol';
const effort = 'low';
const timeoutMs = 180_000;
const repo = new URL('../../', import.meta.url);
const [panel, skill, runtime] = await Promise.all([
  readFile(new URL('dist/panel.html', repo), 'utf8'),
  readFile(new URL('plugin/skills/track-agent-execution/SKILL.md', repo)),
  readFile(new URL('package.json', repo), 'utf8'),
]);
/** Calcula huella de artefactos de la corrida sin conservar el contenido. */
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const runProcess = promisify(execFile);
const store = resolve('dist');
await mkdir(store, { recursive: true });
const output = await mkdtemp(join(store, 'bench-8.6-cli-'));
/** Escribe artefactos JSON derivados dentro del directorio nuevo de la corrida. */
const writeJson = (name, value) => writeFile(join(output, name), JSON.stringify(value, null, 2) + '\n');
/** Añade una fila JSONL de resultados a un artefacto de la corrida. */
const emit = (name, value) => appendFile(join(output, name), JSON.stringify(value) + '\n');
const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
await writeJson('manifest.json', {
  schemaVersion: 1, sourceCommit, startedAt: new Date().toISOString(), binaryVersion,
  node: process.version, os: process.platform, runtime: JSON.parse(runtime).version,
  pluginReferenceVersion: '1.0.4', panelResource: 'v4', sqliteSchema: 2,
  skillSha256: sha256(skill), panelSha256: sha256(panel), scheduleSha256: sha256(JSON.stringify(schedule)),
  model, effort, timeoutMs, approval: 'never', sandbox: 'read-only', analytics: false,
  providerCacheTemperature: null, historyPersistence: 'none', resume: 'new process and exact synthetic session ID',
  timings: 'process wall time including startup, excluding SQLite inspection and operator pause',
  rubric: 'BENCHMARKS.md#matriz-criterios-y-presupuesto', schedule,
});
console.log(output);

/** Valida contadores de tokens y deriva entrada no almacenada en caché. */
function parseUsage(usage) {
  if (!usage) return null;
  const { input_tokens: input, cached_input_tokens: cachedInput, output_tokens: output } = usage;
  if (![input, cachedInput, output].every((n) => Number.isSafeInteger(n) && n >= 0) || cachedInput > input) return null;
  return { input, cachedInput, uncachedInput: input - cachedInput, output, total: input + output,
    reasoningOutput: usage.reasoning_output_tokens ?? null, cacheWriteInput: usage.cache_write_input_tokens ?? null };
}

/** Clasifica un mensaje del proceso sin conservar el texto sensible del error. */
function errorKind(message) {
  if (/rate limit|usage limit|quota|429/i.test(message)) return 'usage_limit';
  if (/unauthorized|authentication|401|403/i.test(message)) return 'authorization';
  if (/provider|connection|network|stream|timeout|temporarily/i.test(message)) return 'transport_or_provider';
  return 'other';
}

/** Lee eventos JSONL del CLI y cuenta líneas dañadas sin abortar la muestra. */
function readEventTrace(stdout) {
  const events = [];
  let malformed = 0;
  for (const line of stdout.split(/\r?\n/).filter(Boolean)) {
    try { events.push(JSON.parse(line)); }
    catch { malformed++; }
  }
  return { events, malformed };
}

/** Ejecuta un turno CLI aislado, con configuración fija y telemetría reducida. */
async function executeTurn({ cwd, url, prompt, resumeId, ephemeral, diagnostics }) {
  const args = ['-a', 'never', 'exec', '--sandbox', 'read-only'];
  if (resumeId) args.push('resume');
  args.push('--json', '--ignore-user-config', '--skip-git-repo-check', '-m', model,
    '-c', 'analytics.enabled=false', '-c', 'history.persistence="none"', '-c', 'mcp_servers={}',
    '-c', `model_reasoning_effort="${effort}"`);
  if (ephemeral) args.push('--ephemeral');
  if (url) args.push('-c', `mcp_servers.agent_plan_tracker.url=${JSON.stringify(url.href)}`,
    '-c', 'mcp_servers.agent_plan_tracker.required=true',
    '-c', 'mcp_servers.agent_plan_tracker.startup_readiness="connection"');
  if (resumeId) args.push(resumeId);
  args.push(prompt);
  const startedAt = new Date().toISOString();
  const start = performance.now();
  let stdout = '';
  let stderr = '';
  let status = 'completed';
  try {
    const child = runProcess(codex, args, { cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    child.child.stdin.end();
    ({ stdout, stderr } = await child);
  } catch (error) {
    ({ stdout = '', stderr = '' } = error);
    status = error.killed ? 'timeout' : 'failed';
  }
  const elapsedMs = Math.round(performance.now() - start);
  const { events, malformed } = readEventTrace(stdout);
  const completed = events.findLast((event) => event.type === 'turn.completed');
  if (!completed && status === 'completed') status = 'incomplete';
  const sessionId = events.find((event) => event.type === 'thread.started')?.thread_id;
  if (resumeId && sessionId !== resumeId) status = 'resume_unverified';
  const items = events.filter((event) => event.type === 'item.completed').map((event) => event.item);
  const answer = items.findLast((item) => item.type === 'agent_message')?.text ?? null;
  const errors = events.filter((event) => event.type === 'error' || event.type === 'turn.failed')
    .map((event) => errorKind(event.error?.message ?? event.message ?? ''));
  if (status !== 'completed' && !errors.length) errors.push(errorKind(stderr));
  if (malformed) errors.push('invalid_jsonl');
  const serverRows = diagnostics.splice(0);
  const calls = items.filter((item) => item.type === 'mcp_tool_call').map((item) => {
    const match = serverRows.findIndex((row) => row.tool === item.tool && row.source !== 'panel');
    const row = match < 0 ? null : serverRows.splice(match, 1)[0];
    const result = item.result;
    const responseError = item.status === 'failed' || Boolean(item.error || result?.isError || result?.is_error);
    return { tool: item.tool, tracker: item.server === 'agent_plan_tracker', status: item.status,
      outcome: row?.outcome ?? null, revision: row?.revision ?? null, durationMs: item.duration_ms ?? null,
      responseBytes: result ? Buffer.byteLength(JSON.stringify(result), 'utf8') : null, responseError,
      class: responseError ? 'failed' : null, retry: row?.outcome === 'replayed' ? true : null };
  });
  return { sessionId, data: { startedAt, elapsedMs, status, errors, usage: parseUsage(completed?.usage),
    answer: answer?.replaceAll(cwd, '[workspace]').replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, '[id]') ?? null,
    observedNativePlanItems: items.filter((item) => item.type === 'todo_list').length,
    observedCompactions: items.filter((item) => item.type === 'context_compaction').length,
    calls, unmatchedServerEvents: serverRows } };
}

/** Proyecta historial sintético y normaliza IDs para comparar continuidad. */
function snapshots(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare('SELECT plan_id, revision, snapshot FROM plan_revisions ORDER BY rowid').all();
    const plans = new Map();
    return rows.map(({ plan_id, revision, snapshot }) => {
      const plan = JSON.parse(snapshot);
      if (!plans.has(plan_id)) plans.set(plan_id, { id: plans.size + 1, activities: new Map() });
      const { id, activities } = plans.get(plan_id);
      for (const activity of plan.activities) {
        if (!activities.has(activity.activityId)) activities.set(activity.activityId, activities.size + 1);
      }
      return { plan: id, revision, progressPercent: plan.progressPercent, activities: plan.activities.map((activity) => ({
        id: activities.get(activity.activityId), parent: activities.get(activity.parentActivityId) ?? null,
        title: activity.title, status: activity.status, position: activity.position,
      })) };
    });
  } finally { db.close(); }
}

/** Ejecuta un caso del calendario en un directorio temporal y libera sus recursos. */
async function runTask(task) {
  const scratch = await mkdtemp(join(tmpdir(), 'tracker-ai-cli-'));
  const cwd = join(scratch, 'project');
  const agents = join(cwd, '.agents');
  const skills = join(agents, 'skills');
  const skillDir = join(skills, 'track-agent-execution');
  const skillFile = join(skillDir, 'SKILL.md');
  const dbPath = join(scratch, 'tracker.sqlite');
  const diagnostics = [];
  const turns = [];
  let server;
  try {
    await mkdir(cwd);
    if (task.condition !== 'A') {
      await mkdir(skillDir, { recursive: true });
      await writeFile(skillFile, skill);
      server = await startHttpServer(panel, { dbPath, workPort: 0, codexPort: 0, log(line) {
        const { at, tool, source, outcome, revision } = JSON.parse(line);
        diagnostics.push({ at, tool, source, outcome, revision });
      } });
      const client = new Client({ name: 'tracker-ai-cli-preflight', version: '1.0.0' });
      try {
        await client.connect(new StreamableHTTPClientTransport(server.codexUrl));
        const { tools } = await client.listTools();
        assert.equal(tools.length, 7);
        const { resources } = await client.listResources();
        assert(resources.some(({ uri }) => uri === 'ui://agent-plan-tracker/v4/panel.html'));
      } finally { await client.close(); }
    }
    let resumeId;
    let previousRevisions = 0;
    for (const [index, prompt] of task.prompts.entries()) {
      let result = { data: { status: 'skipped_no_resumable_turn', usage: null, calls: [], errors: ['missing_session'], answer: null } };
      if (index === 0 || resumeId) {
        result = await executeTurn({ cwd, url: server?.codexUrl, prompt, resumeId,
          ephemeral: task.prompts.length === 1, diagnostics });
      }
      resumeId = result.data.status === 'completed' && /^[0-9a-f-]{36}$/i.test(result.sessionId) ? result.sessionId : undefined;
      const history = server ? snapshots(dbPath) : [];
      const data = { ...result.data, runId: task.runId, turn: index + 1, revisions: history.slice(previousRevisions) };
      previousRevisions = history.length;
      await emit('turns.ndjson', data);
      turns.push(data);
    }
  } finally {
    await server?.close();
    for (const path of [skillFile, dbPath, `${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`]) await rm(path, { force: true });
    for (const path of [skillDir, skills, agents, cwd, scratch]) {
      await rmdir(path).catch((error) => {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') throw error;
      });
    }
  }
  return turns;
}

for (const [index, task] of schedule.entries()) {
  const turns = await runTask(task);
  console.log(`[${index + 1}/${schedule.length}] ${task.runId} ${turns.map((turn) => turn.status).join('/')}`);
}
await writeJson('completed.json', { finishedAt: new Date().toISOString(), scheduledTasks: 30, scheduledTurns: 39 });
