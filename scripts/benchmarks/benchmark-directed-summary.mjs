/** Agrega muestras NDJSON de los benchmarks dirigidos sin volver a medirlas. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

/** Calcula rangos por nearest-rank sobre las observaciones de una celda. */
function distribution(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const at = ratio => sorted[Math.ceil(sorted.length * ratio) - 1];
  return { n: sorted.length, min: sorted[0], p50: at(.5), p95: at(.95), p99: at(.99), max: sorted.at(-1) };
}

/** Agrupa filas por campos de escenario y agrega latencia, bytes y errores. */
function group(records, fields) {
  const groups = Map.groupBy(records, row => JSON.stringify(fields.map(key => row[key])));
  return [...groups].map(([key, rows]) => ({
    ...Object.fromEntries(JSON.parse(key).map((value, i) => [fields[i], value])),
    latencyMs: distribution(rows.map(row => row.ms)),
    bytes: distribution(rows.flatMap(row => row.bytes === undefined ? [] : [row.bytes])),
    errors: rows.filter(row => row.code).length,
  }));
}

const reports = [];
for (const file of process.argv.slice(2)) {
  const rows = (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const config = rows[0];
  const completion = rows.at(-1);
  assert.equal(completion.type, 'complete', 'Recording must finish before aggregation');
  const resources = rows.filter(row => row.type === 'resources');
  const common = { file, config, completion };
  if (config.mode === 'contention') {
    const probes = rows.filter(row => ['baseline', 'lock-only', 'during', 'after'].includes(row.type));
    const adjusted = probes.filter(row => row.type === 'during').map(row => ({
      ...row, extraMs: row.ms - probes.find(base => base.type === 'lock-only' &&
        base.repetition === row.repetition && base.entry === row.entry && base.context === row.context).ms,
    }));
    reports.push({ ...common, probes: group(probes, ['type', 'entry', 'context', 'delay']),
      adjusted, writes: rows.filter(row => ['blocked-write', 'recovered-write'].includes(row.type)), resources });
  } else if (config.mode === 'policy') {
    const writes = rows.filter(row => row.type === 'policy');
    reports.push({ ...common, writes: group(writes, ['holdMs', 'code']),
      independentReads: group(writes.map(row => ({ ...row, ms: row.independentMs, code: null })), ['holdMs']) });
  } else if (config.mode === 'polling') {
    reports.push({ ...common,
      polls: group(rows.filter(row => row.type === 'poll'), ['count', 'catalog', 'stale', 'changed']),
      pages: group(rows.filter(row => row.type === 'list'), ['count', 'page']) });
  } else if (config.mode === 'diagnostics') {
    reports.push({ ...common, resources });
  } else if (config.mode === 'soak') {
    const reads = rows.filter(row => row.type === 'request');
    const writes = rows.filter(row => row.type === 'write');
    const load = resources.filter(row => row.phase === 'load');
    reports.push({ ...common,
      reads: group(reads, ['entry', 'state']), writes: group(writes, ['entry']),
      timeBuckets: group(reads.map(row => ({ ...row, minute: 5 * Math.floor(row.startMs / 300000) })), ['minute']),
      resources: Object.fromEntries(['rss', 'heapUsed', 'external', 'cpuMs', 'elu', 'loopP99Ms'].map(key =>
        [key, distribution(load.map(row => row[key]))])),
      sockets: distribution(load.map(row => row.resources.filter(resource => resource === 'TCPSocketWrap').length)),
      idle: resources.filter(row => row.phase.startsWith('idle-')),
      endpoints: [resources[0], resources.find(row => row.phase === 'end-load')],
    });
  }
}
console.log(JSON.stringify(reports, null, 2));
