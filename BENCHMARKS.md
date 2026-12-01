# Performance Benchmarks

The software baseline used runtime 0.1.0, resource v4, and SQLite v2; the MCP and persistence benchmarks require neither a plugin nor a model. Run them from the repository root with a clean installation and no other load-generating processes. Compare runs with the same machine, Node.js version, workload, and diagnostics setting. Record the checkout and runtime fingerprint alongside each result.

```powershell
npm ci
npm run build
node scripts/benchmarks/benchmark.mjs 60
node scripts/benchmarks/benchmark.mjs 60 --diagnostics
$results = 'path/to/results-directory'
node scripts/benchmarks/benchmark-sqlite.mjs (Join-Path $results 'results.json')
$env:CHROMIUM_PATH = 'path/to/chromium'
node tests/browser/panel-visual.mjs "$env:CHROMIUM_PATH" --benchmark
```

The MCP runner prints the results directory under `dist/bench-*`; pass it to the SQLite script after the server exits. Results include a synthetic SQLite database. The SQLite script uses prepared, read-only queries and three repetitions of 500 reads per query. It measures SQLite and row materialization, with a variant that adds `JSON.parse`; it does not separately cover Zod validation, write commits, or transport overhead. The visual suite accepts the Chromium path as an argument or through `CHROMIUM_PATH`; `--benchmark` mode prints measurements to stdout. Ordinary panel tests use the default mode.

## Matrix and Criteria

- Real MCP over Streamable HTTP on two ephemeral loopback ports. The generator and server run in separate processes. They share a machine and therefore compete for CPU and memory.
- Snapshot reads with 4, 100, and 420 activities. Ten-item listings with 1, 32, and 128 plans per context and a second-page read. Comparison with a known revision, with and without a catalog. Alternating activation, independent creation, history with 1 and 256 revisions at the start of each block, and simultaneous Work/Codex updates.
- Five warm-up requests per scenario and three repetitions. Sample sizes range from 20 to 96 per repetition. Percentiles use the nearest-rank method. With small samples, p99 may be the maximum. Double-write throughput is expressed as pairs per second. Byte counts are the logical JSON response measured, excluding HTTP/MCP frames and compression.
- Progression through 128, 512, and 2,048 new diagnostic identifiers, with and without diagnostics. The callback discards logs to avoid measuring log-disk I/O. These identifiers do not create plans or persisted contexts on their own. Active resources are Node resource types, not a complete descriptor census.
- Concurrent reads with 1, 8, and 32 in-flight requests. Sustained load uses batches of 32 catalog reads, approximately one batch per second, followed by ten seconds of idle time. It measures CPU, RSS, heap, external memory, event-loop utilization, and p99 delay with 20 ms sampling. This duration reveals short trends; it cannot rule out slow leaks.
- Chrome runs the real React bundle with a simulated bridge. It measures from navigation or refresh click until the expected revision title is visible and the next frame is reached. One warm-up iteration and five measurements per size are used. The measurement includes startup, bridge, validation, and frame scheduling. It is not pure render time or performance on a real host.

No production capacity or latency target has been established.

## Directed Measurements

Run each profile separately after building:

```sh
node scripts/benchmarks/benchmark-directed.mjs soak
node scripts/benchmarks/benchmark-directed.mjs contention
node scripts/benchmarks/benchmark-directed.mjs polling
node scripts/benchmarks/benchmark-directed.mjs diagnostics --diagnostics
node scripts/benchmarks/benchmark-directed.mjs policy
```

The directed runner uses synthetic SQLite data and writes samples under `dist/bench-*`. The soak samples concurrent panel reads and periodic writes for 30 minutes and then observes idle behavior. Contention holds an external SQLite write lock while independent reads run. Polling varies catalog size and revision state. Diagnostics tests resource use under distinct synthetic contexts. Policy varies lock duration. To compare builds, set `TRACKER_BENCHMARK_SERVER` to the absolute path to `dist/src/server/http.js` in a built checkout with its own dependencies.
