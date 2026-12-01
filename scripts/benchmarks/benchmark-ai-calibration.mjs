/** Calibra un par CLI A/B o mide artefactos sintéticos; no ejecuta matrices completas. */
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { startHttpServer } from '../../dist/src/server/http.js';

const [option, executable] = process.argv.slice(2);
const artifactsOnly = option === '--artifacts-only';
const codex = option ?? 'codex';
assert(!executable, 'Uso: node scripts/benchmarks/benchmark-ai-calibration.mjs [ruta-de-codex | --artifacts-only]');
const model = 'gpt-6.2-sol';
const effort = 'low';
const prompt = 'Calcula 25 × 4. Responde solo con el número.';
const skillFile = new URL('../../plugin/skills/track-agent-execution/SKILL.md', import.meta.url);
const panel = await readFile(new URL('../../dist/panel.html', import.meta.url), 'utf8');
const cwd = await mkdtemp(join(tmpdir(), 'tracker-ai-calibration-'));
const skillRoot = join(cwd, '.agents');
const skillsDir = join(skillRoot, 'skills');
const skillDir = join(skillsDir, 'track-agent-execution');
const installedSkill = join(skillDir, 'SKILL.md');
const diagnostics = [];
const runProcess = promisify(execFile);
/** Calcula bytes UTF-8 de una representación JSON lógica para calibración. */
const jsonBytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');

/** Ejecuta una condición aislada y devuelve su uso, respuesta y medidas MCP. */
async function run(condition, serverUrl) {
  const args = ['-a', 'never', 'exec', '--json', '--ephemeral', '--ignore-user-config',
    '--sandbox', 'read-only', '--skip-git-repo-check', '-m', model,
    '-c', 'analytics.enabled=false', '-c', 'mcp_servers={}',
    '-c', `model_reasoning_effort="${effort}"`];
  if (serverUrl) args.push(
    '-c', `mcp_servers.agent_plan_tracker.url=${JSON.stringify(serverUrl.href)}`,
    '-c', 'mcp_servers.agent_plan_tracker.required=true',
    '-c', 'mcp_servers.agent_plan_tracker.startup_readiness="connection"',
  );
  args.push(prompt);

  const start = performance.now();
  let stdout;
  try {
    const execution = runProcess(codex, args, { cwd, timeout: 60_000, windowsHide: true });
    execution.child.stdin.end();
    ({ stdout } = await execution);
  } catch (error) {
    throw new Error(`Condición ${condition}: ${error.killed ? 'tiempo de espera agotado' : 'Codex terminó con error'}.`);
  }
  const elapsedMs = Math.round(performance.now() - start);
  const events = stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line));
  const usage = events.findLast((event) => event.type === 'turn.completed')?.usage;
  const items = events.filter((event) => event.type === 'item.completed').map((event) => event.item);
  const answer = items.findLast((item) => item.type === 'agent_message')?.text?.trim();
  assert(usage, `Condición ${condition}: falta el uso del turno.`);
  assert.equal(answer, '100', `Condición ${condition}: la respuesta no coincide con el oráculo.`);
  assert(!items.some((item) => item.type === 'mcp_tool_call'), `Condición ${condition}: hubo seguimiento MCP.`);
  const { input_tokens: input, cached_input_tokens: cachedInput, output_tokens: output } = usage;
  assert([input, cachedInput, output].every((value) => Number.isSafeInteger(value) && value >= 0));
  assert(cachedInput <= input, `Condición ${condition}: uso de caché incompatible.`);
  return {
    condition, elapsedMs, input, cachedInput, uncachedInput: input - cachedInput, output,
    total: input + output, reasoningOutput: usage.reasoning_output_tokens ?? null,
    cacheWriteInput: usage.cache_write_input_tokens ?? null,
  };
}

let server;
const client = new Client({ name: 'tracker-ai-calibration', version: '1.0.0' });
try {
  server = await startHttpServer(panel, {
    workPort: 0, codexPort: 0,
    log(line) {
      const { tool, outcome } = JSON.parse(line);
      diagnostics.push({ tool, outcome });
    },
  });
  await client.connect(new StreamableHTTPClientTransport(server.codexUrl));
  const { tools } = await client.listTools();
  assert.equal(tools.length, 7);
  const instructions = client.getInstructions() ?? '';
  const artifacts = {
    skillFileBytes: (await readFile(skillFile)).byteLength,
    mcpInstructionBytes: Buffer.byteLength(instructions, 'utf8'),
    toolsJsonBytes: jsonBytes(tools),
    tools: tools.map(({ name, description, inputSchema, outputSchema }) => ({
      name, descriptionBytes: Buffer.byteLength(description ?? '', 'utf8'),
      inputSchemaJsonBytes: jsonBytes(inputSchema),
      outputSchemaJsonBytes: outputSchema ? jsonBytes(outputSchema) : null,
    })),
  };

  const results = { artifacts };
  if (!artifactsOnly) {
    const codexVersion = execFileSync(codex, ['--version'], { encoding: 'utf8', windowsHide: true }).trim();
    const a = await run('A');
    await mkdir(skillDir, { recursive: true });
    await copyFile(skillFile, installedSkill);
    const b = await run('B', server.codexUrl);
    assert.equal(diagnostics.length, 0, 'La instancia recibió una llamada de herramienta o un error de transporte.');
    Object.assign(results, { codexVersion, model, effort, prompt, runs: [a, b] });
  }
  const call = async (name, args) => {
    const result = await client.callTool({
      name, arguments: args, _meta: { threadId: 'tracker-ai-context-size-fixture' },
    });
    assert(!result.isError, `Falló la sonda sintética ${name}.`);
    return result;
  };
  const absence = await call('plan_get', {});
  assert.equal(absence.structuredContent.result.status, 'unbound');
  const created = await call('plan_create', {
    title: 'Inventario ficticio', description: 'Contrastar los datos de un catálogo de ejemplo.',
    objective: 'Verificar los dos hitos de una conciliación.', operationId: 'create-1',
    activities: [
      { title: 'Validar', description: 'Comprueba cantidades e identificadores de la muestra.' },
      { title: 'Conciliar', description: 'Compara el total obtenido con el declarado.' },
    ],
  });
  const plan = created.structuredContent.plan;
  const snapshot = await call('plan_get', {});
  assert.equal(snapshot.structuredContent.result.status, 'snapshot');
  const updated = await call('plan_update', {
    planId: plan.planId, expectedRevision: plan.revision, operationId: 'update-1',
    changes: [{ type: 'set_status', activityId: plan.activities[0].activityId, status: 'in_progress' }],
  });
  assert.equal(updated.structuredContent.plan.revision, plan.revision + 1);
  artifacts.syntheticResponseBytes = {
    unbound: jsonBytes(absence), snapshot: jsonBytes(snapshot), update: jsonBytes(updated),
  };
  console.log(JSON.stringify(results, null, 2));
} finally {
  try {
    await client.close();
  } finally {
    try {
      await server?.close();
    } finally {
      await rm(installedSkill, { force: true });
      for (const dir of [skillDir, skillsDir, skillRoot, cwd]) {
        await rmdir(dir).catch((error) => {
          if (error.code !== 'ENOENT') throw error;
        });
      }
    }
  }
}
