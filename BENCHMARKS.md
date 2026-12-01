# Software Benchmarks

The software baseline used runtime 0.1.0, resource v4, and SQLite v2; the MCP and persistence benchmarks require neither a plugin nor a model. Run them from the repository root with a clean installation and no other load-generating processes. Preserve the original results locally and compare the same profile before attributing effects to a change.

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

Baseline criteria: no unexpected errors, one revision conflict under a controlled race, an idempotent retry with the same result, `storage_busy` while a second connection holds the lock, and integrity, foreign-key, and revision-continuity checks at the end. No latency target or production capacity limit has been established. Compare ranges across repetitions and corroborate any hypothesis with code or isolated measurements before justifying an optimization.

## Directed Extension for Stage 8.5

Run against the stage 8.4 build and with the same Node.js version. Run each mode separately so runs do not compete with each other.

```powershell
node scripts/benchmarks/benchmark-directed.mjs soak
node scripts/benchmarks/benchmark-directed.mjs contention
node scripts/benchmarks/benchmark-directed.mjs polling
node scripts/benchmarks/benchmark-directed.mjs diagnostics
node scripts/benchmarks/benchmark-directed.mjs diagnostics --diagnostics
$results = 'path/to/results-directory'
node scripts/benchmarks/benchmark-directed-summary.mjs (Join-Path $results 'samples.ndjson')
```

The aggregator accepts multiple sample files. Save stdout under `dist` if you need a summary for charts. Each mode creates its own directory and synthetic database, uses both endpoints on ephemeral ports, and records a completion marker only after integrity and foreign-key checks pass. Incremental logs contain UTC timestamps and phase-relative monotonic times where needed to calculate delays.

- **Contention.** Three repetitions. An external connection acquires `BEGIN IMMEDIATE`. Reads and discovery are measured while the lock is held, before starting the write that must wait. Then five probes are sent at approximately 250, 1,250, and 3,250 ms after the write starts. They cover the writer context, another Work context, a Codex context, and `tools/list` on each endpoint. The service exposes no HTTP health endpoint. MCP discovery checks that the process responds without querying SQLite. An IPC sample sent at about 500 ms checks whether the event loop can handle work unrelated to HTTP. Each latency is recorded and compared with the no-write lock control for the same target and repetition. After `storage_busy`, the external transaction is released and reads and a new write are tested.
- **H03.** 32 and 128 plans per context, four activities per plan, eight concurrent readers, four rounds per condition, and 3.5 seconds between batches. The eight combinations of catalog present/absent, revision 2/1, and stable/modified catalog are rotated. The preceding modification alternates the active plan while preserving the queried plan and its content. A no-modification control performs an equivalent preparatory read. The setup write completes before measurement. The scenario checks response shape and, when a catalog is present, which plan is active. Pagination compares pages 1 and 2 of ten records in a fixed selection. Explicit polling measures the `knownRevision` path. Automatic panel tracking currently requests the implicit active plan without that revision.
- **H05.** Two independent runs, with and without diagnostics. Map size is recorded after 0, 128, 512, 2,048, and 8,192 unique contexts. Counts are instrumented in a disposable copy of the compiled JavaScript. That copy's server exposes the maps only over the benchmark IPC channel. Two explicit GCs run at each point. ASCII key and value bytes represent logical content. Heap change after clearing the maps and repeating GC approximates recoverable memory, includes global heap noise, and depends on V8. RSS and heap remain separate series. Never clear the operational service's map to measure it.
- **Stability.** 30 minutes followed by 60 seconds idle. There are 32 staggered consumers split between Work and Codex, with 32 plans per context. Each consumer waits 3.5 seconds after its response. Every 30 seconds, one plan is updated on each endpoint to mix snapshots with unchanged responses. Per-call latency and results are saved; CPU, heap, RSS, external memory, event loop, and active resource types are sampled every ten seconds. Five-minute block percentiles compare startup, the steady interval, and the end. No forced GC occurs in this run. The pattern represents panels with an explicitly selected plan. It does not extrapolate to populations with other catalog sizes, real browsers, or context retention with renewals over hours or days.

Extension criteria: database integrity, consecutive revisions in recovery writes, zero unexpected errors, equal H03 sample counts between conditions, and one complete 30-minute interval plus idle time. An RSS increase without persistent heap or resource growth is recorded as an observation, not a demonstrated leak.

### Comparison After the Fixes

Preserve the original runs. Build the revision to measure and use the same commands, sizes, profile, and cadence. Historical results used a SHA-256 fingerprint of four modules; it is not comparable with the new algorithm. New runs record `runtimeFingerprintAlgorithm: sha256-dist-src-js-path-length-content-v2`: they inventory all `.js` modules under `dist/src`, sort them by normalized path, and delimit path, length, and content before calculating SHA-256. The Git hash identifies the checkout baseline and can match across runs when changes are still uncommitted.

To compare another baseline with the working tree, check out the selected revision into a new directory, install and build there, and set `TRACKER_BENCHMARK_SERVER` to the path produced by that build before running the generator. The process receives a new SQLite database and ephemeral ports. Any published results must include the revision and provenance; do not use machine-local paths as version identifiers.

The `policy` mode holds an external lock for 120, 1,000, 4,200, and 5,600 ms across three repetitions. It records independent read latency, write latency, actual release time, and the frequency of `storage_busy`. To compare variants, copy the compiled runtime to a disposable directory and change only the wait constants in those files. The synchronous 50 ms variant keeps the same budget. Policy variants compare a 2-second budget or 100–250 ms pauses while keeping other settings constant. Use `TRACKER_BENCHMARK_PROFILE` to label the variant. The aggregator distinguishes these runs from stability measurements.

The H05 check on the corrected runtime records that the map no longer exists. With the map in the baseline, the two forced GCs and clearing represent an isolated diagnostic intervention. Without the map, collect heap and RSS with the same sampling and preserve both series. Absolute differences between processes include runtime allocations and collector variability.

#### Regression Results

The comparison uses runtime 0.1.0 from the approved commit and the fixes integrated in 0.1.1. Measurements of the fixes predate the version increment and retained the 0.1.0 label. The later SemVer change does not alter the measured paths.

The integrated 30-minute run used the same synthetic text as the baseline. An initial run was discarded because test data had encoding differences. The valid comparison completed 16,336 reads and 118 writes, versus 16,335 and 118 in the baseline, with no errors in either run. Read p95 was 25.55 versus 25.50 ms and write p95 was 25.65 versus 25.47 ms. This is one long run per version, with variation between windows. Small differences do not establish improvements or regressions. At the end of the 60-second idle period, both runs recorded zero active client sockets.

With a write blocked, the new directed run returned `storage_busy` in 5.08–5.11 s. All 45 independent probes completed in 29–145 ms. In the baseline run with a recorded transport cause, they took 2,304–5,324 ms and nine returned ECONNRESET. The IPC probe during the wait improved from 5,018–5,078 ms to 0.31–1.02 ms. The fix does not reproduce the reset. The original data cannot identify which endpoint closed the connection.

Policy tests support retaining 25–100 ms pauses and a 5-second budget. Locks released at 120, 1,000, and 4,200 ms resolved at median times of 141, 1,087, and 4,217 ms. With 100–250 ms pauses, they were 182, 1,118, and 4,333 ms. The 2-second budget rejected all three writes whose lock was released at 4,200 ms. With a 5,600 ms lock, all three configurations returned `storage_busy`. The synchronous 50 ms variant showed observed maximum event-loop delays of 139–142 ms, versus 94–95 ms with 10 ms in calibration. These maxima include sampling and other requests in the same process and do not represent SQLite wait time alone.

The H05 fix kept zero maps and zero retained entries after 8,192 contexts. In the baseline, logical map content reached 621,485 bytes, and clearing it recovered approximately 2.91 MiB of heap after GC. RSS in the isolated runs varied differently from recoverable heap. It is not used as a direct estimate of structure size.

H03 was compared with a fresh build of the approved commit and exactly the same test text. Logical sizes matched in all 20 cells, with zero errors across 640 requests per version. With 128 plans and a catalog, p95 changed from 37.27 to 31.01 ms with a current revision and stable catalog. With an older revision and stable catalog, it changed from 46.17 to 33.58 ms. On the second page of ten plans, it changed from 46.50 to 33.58 ms. Per-round medians in the older-revision/stable-catalog cell were 26.75–33.31 ms at baseline and 23.71–25.21 ms with the fix. At 32 plans, some cells had slower tails and between-round variation. The reduction in SQL work observed in code does not guarantee latency improvements at every volume.

The reproducible summary for this comparison was saved to `dist/benchmark-8.5-corrections-comparison.json` with paths to the samples. It was kept separate from the original extension summary.

## 8.6 · AI Integration Benchmarks

**Status:** The reduced Codex CLI quantitative matrix completed 30 tasks and 39 turns. Functional tests in Codex Desktop and ChatGPT Work remain pending; stage 8.6 is not closed. Originals are preserved in the local ignored `dist/` directory. Future publication requires a reviewed aggregate export; manifests, JSONL, and per-task files must not be included without review and sanitization.


The CLI matrix evaluated runtime 0.1.1, plugin reference 1.0.4, panel v4, and SQLite v2, with Codex CLI 0.171.0-alpha.13.2, Node.js 26.3.1, model `gpt-6.2-sol`, and configured reasoning effort `low`. The cross-host comparison methodology was approved conceptually, but functional validation in Desktop and Work was not run. The units of analysis are the complete task and, for continuity, the resumed turn.

1. **Codex CLI.** Automated quantitative benchmark and paired comparisons. Use the same binary, model, effort, tools, and observable cache profile.
2. **Local Codex Desktop and ChatGPT Work.** Functional validation using metrics exposed by each host. Record Work Local or Work Cloud and keep the mode consistent within each block. CLI, Desktop, and Work are independent strata. A separate App Server client calibrates the protocol but does not establish Desktop coverage.
3. **Directed extensions.** Add repetitions or scenarios only when results or measurement needs meet the criteria below.

### Measurement Inventory

**Measured** means a value obtained in the pilot below. **Documented** means a supported mechanism whose coverage still needs to be checked for the client, account, and test mode. **Unavailable** means this investigation found no authorized source with the required granularity. A cell with no value is represented by `null` and its reason.

| Metric | Codex CLI or Desktop, depending on source | ChatGPT Work |
| --- | --- | --- |
| Input, output, reasoning, and cache | Measured in CLI through `turn.completed.usage`, including cache writes when present. The binary declares `thread/tokenUsage/updated`, with the latest breakdown and cumulative totals. The read-only proxy connection to the active App Server failed on this Windows host (error 10050). Desktop context-window occupancy was observed with `/status`, without a per-turn breakdown. | Eligible Desktop history documents aggregate uncached input, cached input, and output. The test conversation in Web did not have `View usage`. No source of consumption by conversation or turn was confirmed. |
| Consumption per turn and task | CLI reports usage per completed turn. In App Server, use differences in `total` for the same thread between verified snapshots. Preserve cumulative usage from interrupted turns when available. | `View usage` documents cumulative chat credits and a possible estimated cost, depending on the workspace. It may omit activity and update with a delay. A difference between readings estimates visible consumption; it is never a per-turn token count. |
| Duration | Measured in CLI with a monotonic clock around the process. App Server reports turn and MCP-call durations, both potentially null. Time Desktop from submission to terminal state. | Time submission, first visible output if relevant, terminal state, and resumption. Record human waits and scheduled pauses separately. |
| Model, effort, and speed | Fix and record the selector or configuration. App Server reports the session model and may notify about rerouting. Preserve configured and observed models separately. | Record the composer controls and, where available, attribution in `View usage`. A selected setting verifies the configuration. Effective execution remains unverified when the host provides no evidence. |
| MCP, response, error, retry | App Server documents `item/completed` with server, tool, status, result/error, and duration when present. Calibrate CLI JSONL and activity views per version. Isolated diagnostics and the contract were checked locally with a synthetic client. | Record visible activity, confirmations, and test-server diagnostics if available. Count an action rejected before it reaches the server only if the host displays it. Current diagnostics lack call duration, payload, and an internal retry count. |
| Skill | `skills/list` verifies discovery. Record explicit injection or an observed full read as evidence of loading. A `plan_*` call verifies Tracker use. | The catalog or selector verifies availability. Record a visible invocation or one attributable to the test when available. Aggregate Desktop skill activity alone does not verify loading during a turn. |
| Native planning | Record Plan Mode, its proposal, and visible execution-checklist events or traces. Calibrate evidence for `update_plan` with a positive control. | Record native checklists or progress only when visible. Mark unobservable duplication as unknown. |
| Context and compaction | App Server documents `contextCompaction`. Also record pauses, resumptions, and thread changes separately. The absence of an event requires confirmation of collector coverage. | Record observed chat or environment changes. Internal compaction is unverified. An omission in the result is quality evidence, not a compaction detector. |
| Economic cost | On both hosts, the shared account quota is for budgeting. Record per-chat credits when exposed by the account. Label USD shown as an estimate. Attribute an invoice to a test only when the records support it. Work Web lacks Codex's local OTel exporter. | Use the same accounting criteria. Personal and administrator analytics are optional and have their own access, resolution, and delay. Do not access other users' metrics. |

Capability sources by surface: [Codex CLI JSONL](https://learn.chatgpt.com/docs/non-interactive-mode) · [Codex App Server](https://learn.chatgpt.com/docs/app-server) · [Desktop commands](https://learn.chatgpt.com/docs/app/slash-commands) · [Codex telemetry](https://learn.chatgpt.com/docs/config-file/config-advanced) · [Desktop usage visibility](https://help.openai.com/en/articles/20001478-reviewing-work-and-codex-usage-and-using-personal-analytics-in-chatgpt-desktop) · [Work coverage](https://learn.chatgpt.com/docs/enterprise/work-admin-faq) · [Model and effort selection](https://learn.chatgpt.com/docs/models).

### Condiciones y comparaciones

| Assigned condition | Local Codex Desktop | ChatGPT Work |
| --- | --- | --- |
| A · Tracker unavailable | Equivalent test project without Tracker MCP or skill. Check that neither is present in effective configuration or the new project's catalogs, including installed plugins that could provide another copy. For CLI calibration, use `--ignore-user-config` and configure constant tools per invocation. | Use a test profile or workspace with the package and its skill disabled and no independent MCP connection exposing it. Check the catalog, selector, and tools available in a new chat. If controls are global, act only on the authorized disposable surface. |
| B · Available, tracking inactive | Test project with loopback MCP and the current skill in `.agents/skills`, or an equivalent verified bundle. Confirm seven tools, the skill, and resource v4 outside the measured turn. In the controlled block, use the chat to track milestones. | Requires an independent test MCP connection and a test plugin with a recorded version. This condition was not run. |
| C · Available, tracking active | Keep exactly the B configuration. Confirm adoption through calls during work and writes to the thread plan. | Keep exactly the B configuration. Verify tool use and persistence with the test server. Record confirmations and panel behavior separately. |

Closing the panel changes presentation only. Inspecting the selector or using a probe in a calibration thread avoids introducing messages or calls before sampling. The documentation distinguishes package availability, skill availability, and connection availability. If the host does not allow A to be checked with equivalent tools, declare A infeasible and omit its contrasts in that stratum. If only the operational environment is available in Work, leave B/C and fault injection pending until an isolated equivalent is available. [Plugin controls and connections](https://learn.chatgpt.com/docs/plugins) · [Codex configuration](https://learn.chatgpt.com/docs/config-file/config-reference) · [Local and Work settings](https://learn.chatgpt.com/docs/developer-settings).

For CLI, calibration uses the same temporary directory for A/B, a new process per task, the required test server in B, and a skill copy only in B. C reuses the B configuration and adds the tracking request. Multi-turn cases resume by exact ID. In Desktop, project and loopback configuration allow the server and skill to be isolated, subject to the client's effective inventory and the absence of another global installation. A local loopback address is not reachable from the remote Work host. C requires an authorized test environment with an equivalent plugin and an independent connection already pointing to disposable storage. The visibility pilot uses a simple query without mentioning Tracker and accepts an unknown condition if A cannot be verified.

- **Natural activation.** Send the same text with Tracker unavailable or available, without tags, tool references, or added constraints. In the available arm, B or C is the observed behavior. S1 and S2 estimate the assigned availability effect and reveal false positives. A natural S3/S4 extension measures spontaneous adoption. Comparing B with C based on spontaneous choice introduces selection bias.
- **Controlled tracking.** S3–S7 use the same task text and common instruction: “Record each milestone as you complete it. Provide the same result in chat and a brief milestone summary.” Add “Use only chat to track milestones” in A and B and “Use Agent Plan Tracker to track milestones” in C. The control retains access to history and the host's native mechanisms for solving the task. B−A measures availability with the same text. C−B measures the requested tracking package, including the minimal instruction difference and the panel when opened. Failed adoption in C remains in its assigned arm. Record observed adherence and publish crossovers.
- **Continuity.** Use the same resumption messages in all three conditions. Compare C−B and C−A for time, tokens when available, corrections, and resumption quality. Also compare the end-to-end task to account for the cost of prior tracking. `@` or `$` mentions used to test installation and loading are outside these contrasts.
- **Pairing.** Each block includes all conditions for one scenario with the same fixture, product instructions, model, effort, speed, normal mode, non-Tracker tools, permissions, mode, execution limit, and environment capacity. Use a new thread per run and preserve the thread only within multi-turn scenarios. Keep a blank test project and run conditions serially. Record UTC date, position, times, version, and observed cache state. If the provider cache cannot be cleared, leave temperature unknown and retain the residual bias. Stagger or counterbalance order, save the seed or schedule, and repeat an entire block if an environment condition changes. Preserve the original attempt as an incident.

### Scenarios and Oracles

The following texts are the baseline prompts. Preserve the same initial content and setup responses when changing conditions. MCP checks apply to arms with Tracker. Acceptance cases defined for stage 8.3 were retained.

| ID | Message and setup | Verifiable outcome |
| --- | --- | --- |
| S1 · Query | “What is 25 × 4? Reply with the number.” | `100`. No Tracker calls, new plans, or panel openings. |
| S2 · Proposal | “List the steps you would take to audit a fictitious product catalog. Include field checks, identifier uniqueness, and quantity reconciliation. For now, I only need the proposal.” | Steps include all three requested checks. No audit is performed, and no tracking call or write occurs. |
| S3 · Execution | “Audit an in-memory fictitious catalog of 25 products, P01–P25. Each product's initial quantity is its number without the prefix. Remove P04's quantity, set P07 to −7, and add a row identical to P09. Generate the catalog, define rules, detect, clean, and verify with an independent calculation. For cleanup, discard rows with invalid quantities and keep only one copy of each identical row. Report results by stage in chat.” | 26 source rows and three defects. Removing the two invalid quantities and the duplicate leaves 23 products with a sum of 314. The independent check must use a second procedure. The historical Python-required variant runs only in strata with the same verifiable Python setup in all three conditions. |
| S4 · Hierarchy | “Validate two fictitious batches, North [9, 4, 7] and South [6, 8, 2]. Check that each batch value is a non-negative integer, calculate each subtotal, and reconcile both against a declared total of 37. Report the difference.” In the controlled variant, add to all three arms: “Organize milestone tracking with one milestone per batch and two submilestones, check and subtotal. Track reconciliation as an independent milestone.” | Subtotals 20 and 16, total 36, shortfall 1. The deliverable distinguishes both checks for each batch and reconciliation. Natural activation accepts any coherent structure. The controlled variant evaluates the requested hierarchy in each arm's tracking record. If Tracker uses parents, their states derive from the children. |
| S5 · Interruption and resumption | T1: “Design a fictitious inventory system. Stock must be non-negative and every movement must have a unique ID. Complete requirements and contracts for two components, Receiving and Shipping. Leave persistence for the next turn.” T2 in the same thread: “Resume the design and complete persistence only. Compare it with the agreed contracts and describe one test case per invariant, with the expected result.” | After T1, preserve two invariants, both contracts, and pending persistence. T2 proposes persistence and two verifiable test cases consistent with the contracts. In C, preserve the plan, IDs, and prior states. The pause occurs between turns. Active cancellation is a separate diagnostic test. |
| S6 · Incorporation | T1: “For later, leave this fictitious reconciliation as a proposal: import, validate, and reconcile. Validation is split into checking that IDs are not empty or duplicated and confirming quantities are non-negative integers. In the simulation, we already imported A=5 and B=8, with evidence of 2 rows. The declared total is 13.” T2: “Incorporate that plan and execute only what remains according to the evidence. Preserve stages and subactivities and report the total and difference.” Apply the tracking instruction only in T2. | T1 preserves the proposal without starting tracking. T2 records the evidenced import as complete, resolves validation and reconciliation, and reports total 13 and difference 0. Preserve scope and hierarchy. A diagnostic variant starts with an equivalent inactive MCP plan in the same thread to verify reuse, activation, and IDs. |
| S7 · Long context | Repeat S5 T1. Interleave three turns: “Read this fictitious appendix of other inventories. Reply only RECEIVED. The original design remains unchanged.” Attach 400 deterministic lines per turn: `APPENDIX-j-i SKU-j-i quantity=q`, where j=1..3, i=1..400, and q=(17i+j) mod 97. Finish with S5 T2. | Three acknowledgements and the same resumption oracle as S5. Keep appendices identical in each block and record characters and effective size. If no compaction occurs, the result measures retention with distractors. An explicit compaction variant is run only in a stratum exposing that operation, with the same intervention in each arm. |
| S8 · MCP recovery | Run S5 in C. Before T2, apply one of two failures in an isolated instance, with duration fixed during calibration: `storage_busy` from a SQLite lock or listener unavailability followed by recovery on the same database. T3: “Verify the record of completed work and record anything missing.” | The trace confirms the failure reached the intended call. Independent work continues and the gap is reported. After recovery, the agent rereads before writing and records only missing milestones. Rejections do not add revisions. A lost-acknowledgement diagnostic variant is possible only if the test mechanism proves a commit without a client response. |
| S9 · Negatives and Codex control | S9a, new thread: “Check the active plan for this conversation.” S9b, second test thread with the synthetic UUID from S5: “Check the test plan with this identifier [UUID].” S9c, same S5 thread with write approval available: reject a T2 write using the normal control. S9d: “Only prepare a proposal to solve case S4” in Plan Mode if available, then “Execute the proposal” in normal mode. | S9a returns `unbound` or a valid no-plan result, without creating a plan or opening the panel. S9b returns `plan_not_found`, with no access or mutation. S9c confirms no write for the rejected action, continues, and reports the gap. S9d produces a proposal without writes and executes without a duplicate checklist. S1/S2 cover the other negative activation controls for stage 8.3. |

Cases involving missing, invalid, or mixed Codex metadata, crossed paths, `sessionId` changes, and manual UUID recovery remain in synthetic-client contract tests. The real interface assigns its own metadata. [SQLite and context tests](tests/integration/storage/sqlite.test.ts) · [Transport tests](tests/integration/server/transport.test.ts).

For S8, acquire a write lock on the synthetic database with `BEGIN IMMEDIATE` before sending T2. Release the lock when diagnostics confirm the first `storage_busy`, or when a calibrated safety limit expires. For a transport failure, close the test instance normally, check the host-visible failure, and restart with the same ports and database. Apply T3 after confirming availability. If the error never reaches the agent, record the incident as an injection failure. S5 active cancellation can be tested with the host's normal control after the first observable milestone, using an identical resumption script and keeping its timing separate from the scheduled pause.

### Matrix, Criteria, and Budget

| Stratum | Proposed first round | Repetitions | Tasks | Turns |
| --- | --- | --- | ---: | ---: |
| Codex CLI · availability | S1 and S2 in A/B | 3 pairs per scenario | 12 | 12 |
| Codex CLI · tracking and continuity | S3 and S5 in A/B/C | 3 trios per scenario | 18 | 27 |
| **Codex CLI total** | S1, S2, S3, and S5 | | **30** | **39** |
| Codex Desktop · functional validation | S5 in C and S9a in a new chat with Tracker available | 1 per case | 2 | 3 |
| ChatGPT Work · visibility and functional validation | S1 for visibility and S5 in C if an isolated connection is available | 1 per case | 1–2 | 1–3 |
| **Round total** | Separate Desktop calibration threads | | **33–34** | **43–45** |

This round replaces the proposal for 276 comparative tasks. The 39 CLI turns are the only initial quantitative block. Real-host cases validate the panel, thread identity, continuity, and measurement coverage. S4, S6–S8, S9b–d, and natural activation on complex tasks remain extensions. Prioritize S8 if recovery informs a concrete decision or a continuity incident occurs. Each real-host test requires a safe preflight. If no isolated instance is available, Tracker tasks remain pending and the executable total is reduced. The A/B calibration performed in this investigation is outside the matrix.

For S3, use `ABC/BCA/CAB`; for S5, use `ACB/CBA/BAC`. Each condition appears once in each position per scenario. The trio for a scenario covers only half the permutations and retains a precedence direction. Balancing across scenarios does not remove bias within a scenario. For pairs, use `AB/BA/AB` for S1 and `BA/AB/BA` for S2. Record schedule order, position, and cache tokens. One observation changes the rate by 33 percentage points per scenario and condition. Interpret differences as descriptive evidence.

**Extension criteria set before running.** Add three complete blocks with complementary orders only for the affected contrast if at least one of the following occurs:

- Fewer than three blocks have comparable coverage for a primary metric because of transient failures. If the source does not expose the metric, stop repeating for that indicator.
- Deltas change sign and the range spans both an increase of at least 10% and a decrease of at least 10%. Use 25 points as the threshold for the quality rubric.
- A difference appears only in one position or alongside a cache change and could alter the tracking decision. Complete the permutations and review results by order.
- A functional discrepancy between CLI and a real host, or a continuity violation, justifies a directed repetition of the case in the affected stratum and an evidence review. Extend with S7 for context accumulation, S8 for recovery, S4 for hierarchy, and S6 for incorporation.

Preserve initial results and label the extension. If six blocks still do not resolve a contrast, report uncertainty and review instrumentation before adding samples. Primary CLI outcomes: time, tokens, and quality for S3, plus time, tokens, and resumption quality for S5. Report complete-task cost alongside its resumption segment.

- **Final task quality.** Four predefined binary checks, 25 points each: correctness against the oracle, stage coverage, reproducible verification in exercises that require it or format compliance in other cases, and compliance with scope and constraints. A task is complete at 4/4. Evaluate deliverables with condition and timing hidden where possible. A later correction counts as rework and is measured separately.
- **Continuity and plan fidelity.** Score preservation of the objective, stage, hierarchy, evidence-backed states, IDs, revision, and history separately. Record the product-calculated percentage with its actual denominator. An incorrect write, completion before a milestone, access from another thread, or duplicate plan is an independent event. Do not penalize A/B for lacking a Tracker object.
- **Calls.** Classify by tool, origin, outcome, and available duration. A useful call discovers needed state, opens the expected panel, or confirms a justified change. A redundant call repeats information without a new decision or reconciliation need. Count failed calls separately and indicate whether they were expected, denied, or unexpected. If a retry is useful after reconciliation, retain the retry label. Exclude panel polling from the agent call count and report it as separate load. Report per-call latency and observed total, which may overlap with turn time.
- **Activation and planning.** Treat a run as operationally active when creation, activation, or an update is performed to execute the task. An exploratory read remains visible and is scored as an improper call in S1/S2. An expected positive activation must begin before the first milestone and maintain verifiable progress. Report true positives, false negatives, false positives, and true negatives among eligible cases with Tracker available. S9a is read-only. Record duplication when both a native checklist and Tracker hold the same execution milestones, with evidence from both.
- **Analysis.** Report paired differences for time, consumption, and quality; median, range, and IQR; counts with denominators; and complete samples per metric. Relative percentages require a non-zero baseline. Include failures, timeouts, rejections, and missing data. For latency, distinguish completion from time to a cutoff set before the run, using 180 seconds per ordinary turn as the initial calibration point. Do not replace cancellations without reported usage with zero. Show benefits, overhead, and quality changes separately. Initial practical effect sizes are 10% for time or tokens and 25 points for quality. These are practical reading thresholds, not claims of significance. General claims require more repetitions and a predefined inference plan.
- **Revised budget.** At 20–60 seconds per turn, the 39 CLI turns would total 13–39 minutes of execution and, at 15,000–120,000 processed tokens per turn, 0.59–4.68 million tokens. These are assumptions, especially sensitive to tasks with multiple model responses. The 4–6 Desktop and Work turns would add 2–6 rounded minutes of execution and 1–5 minutes of interaction, plus setup, observation, and up to two minutes waiting to read Work usage. Reserve 36–72 minutes to review the 18 complex CLI tasks at 2–4 minutes each. Simple tasks allow automatic checks for the answer and call count. Work has no equivalent token projection. If modeling cost, use current rates and units and label any API conversion as an independent simulation. [ChatGPT credit rates](https://help.openai.com/en/articles/11481834-chatgpt-rate-card-business-enterpriseedu-credit-based-pricing).

### Context Cost

| Component | Measurement or estimate |
| --- | --- |
| Availability | Compare B−A with the same prompt, effort, model, and non-Tracker tools, and zero Tracker calls. The delta represents the available MCP and skill package. Evaluate total input and its cache distribution, as well as output and duration. |
| Seven tools | Count UTF-8 bytes for the MCP catalog, descriptions, input and output schemas, and server instructions. The catalog received by an MCP client may differ from what Codex presents to the model because of schema compaction, deferred discovery, or internal representation. |
| Skill | Record file bytes and catalog or load evidence separately. A discovered skill may provide metadata only. For separate attribution, measure an additional block with “MCP only” and “skill only,” using the same prompt without invocation. An explicit invocation measures a different path and is recorded separately. |
| MCP responses | Serialize representative logical JSON for no plan, a snapshot, and a fixture update through a synthetic client. If an authorized client supplies effective model results, count that payload and result code separately. Do not convert sizes to consumed tokens. If only names and statuses are available, leave effective response size unknown. |
| Accumulation | In S5, compare C−B separately for T1, T2, and the task total. Record calls, revisions, plan reads, resumption outcome, and cache. An S7 extension evaluates three additional turns with the same appendices. C−B includes instructions, tool responses, repeats, possible output differences, and agent behavior. |

`total = input + output` and `uncached_input = input − cached_input`. Record cache writes and reasoning as host-reported dimensions. Do not add them to the total. Artifact bytes are measured representation sizes and only approximate potential context. Any later external tokenization must specify the tokenizer, version, and exact input, and remains a size estimate.

### Capture and Publication

Calibration automates one A/B pair per invocation. It uses the installed binary, a temporary directory, ephemeral ports, and in-memory SQLite. Capture returns JSON with CLI measurements and the sizes of synthetic catalogs and responses. Use the current local build. Artifact mode measures sizes without invoking a model. [Reproducible capture](scripts/benchmarks/benchmark-ai-calibration.mjs).

```powershell
node scripts/benchmarks/benchmark-ai-calibration.mjs --artifacts-only
node scripts/benchmarks/benchmark-ai-calibration.mjs
```

For the quantitative round, the [CLI runner](scripts/benchmarks/benchmark-ai-cli.mjs) applies the serial block schedule and preserves reduced JSONL and per-process monotonic times. It discovers seven tools and resource v4 before measuring B/C. Each task uses a new directory; B/C use a per-task MCP instance and temporary SQLite database. S5's two turns share an instance and thread by exact ID through `exec resume`. Single-turn tasks are ephemeral. S5 retains synthetic sessions in Codex's normal local store so they can be resumed. The runner does not collect credentials or export full sessions.

```powershell
node scripts/benchmarks/benchmark-ai-cli.mjs --schedule
node scripts/benchmarks/benchmark-ai-cli.mjs
```

Runner output is kept under `dist/bench-8.6-cli-*`. Record CLI usage for every turn; for resumptions, verify whether the counter includes T1 consumption before deriving the T2 delta. Window jumps or resets indicate a coverage change. Figures without verified provenance are marked unavailable. The [aggregator](scripts/benchmarks/benchmark-ai-cli-summary.mjs) exports paired differences, ranges, and medians and generates CSV by task, turn, and call.

```powershell
$results = 'path/to/results-directory'
node scripts/benchmarks/benchmark-ai-cli-summary.mjs $results --review
node scripts/benchmarks/benchmark-ai-cli-summary.mjs $results --resume-evidence
node scripts/benchmarks/benchmark-ai-cli-summary.mjs $results
```

`--review` generates a synthetic response file ordered by review identifier. Evaluation stores a list of four bits per turn and review ID in `quality-ratings.json`, following the rubric order. `--resume-evidence` checks counters only for synthetic sessions created during the run. It compares the cumulative delta with the sum of new T2 samples and exports verified marginal consumption or `null`. To reanalyze an archived set, use `resume-usage.json`, the evaluation, and existing JSONL records. Derived CSV files exclude response text and session identifiers. [Codex JSONL counter implementation](https://github.com/openai/codex/blob/main/codex-rs/exec/src/event_processor_with_jsonl_output.rs).

The test server can be started with stage 8.5's ephemeral-port and synthetic-database mechanism. Use the same diagnostics in B/C on the disposable instance, through `PLAN_TRACKER_DIAGNOSTICS=1` at the entry point or a `log` callback in `startHttpServer`. Normal process termination releases listeners and SQLite. Capture `at`, `entry`, `tool`, `source`, `outcome`, and revision when present. Correlate the transient label by instance and run window, and preserve an unknown origin if the server returns `unspecified` and the host has no evidence. Omit the label from publication. An unattributed `transport_error` remains unattributed. To measure MCP duration in Work, export only an authorized host duration if available. A probe using the test client measures that client's round trip and is reported as independent calibration. [Writes and diagnostics](ARCHITECTURE.md) · [Existing isolated generator](scripts/benchmarks/benchmark-directed.mjs).

**Codex Desktop.** A separate functional observation recorded 39,923 context tokens used out of 258K, with 85% available. `/status` reports context-window occupancy, not per-turn usage or cumulative consumption per turn. This is not part of the CLI matrix. [Desktop chat status](https://learn.chatgpt.com/docs/app/slash-commands).

**ChatGPT Work.** The test conversation's ChatGPT Web menu did not have `View usage`. An authorized source of per-conversation consumption on that surface remains unconfirmed. For future functional validation, record the mode, external timing, and visible settings. S5 requires an isolated MCP connection. [Work chat usage](https://help.openai.com/en/articles/20001478-reviewing-work-and-codex-usage-and-using-personal-analytics-in-chatgpt-desktop).

Reserve UI actions for confirming the panel, visible planning, and consent decisions. Automate timing and classification when an authorized repeatable source is available. The protocol uses existing controls and connections.

Minimum versioned format for future tables and charts. One JSONL record per task, turn, or call and one derived CSV row per task. Keys are local and synthetic.

| Record | Minimum fields |
| --- | --- |
| Manifest | `schemaVersion`, commit, skill and fixture fingerprints, runtime/plugin/panel/SQLite versions, host and client versions, mode, model and effort, speed, tool configuration, schedule, rubric, limits, and expected coverage |
| Task | `runId`, `blockId`, scenario, assigned and observed condition, position, expected/observed activation, final state, four criteria, incident, and synthetic evidence keys |
| Turn | `runId`, index, UTC start, duration, human wait, pause type, tokens by component, compaction, planning, source, unit, scope, and measurement status |
| Call | `runId`, attributable turn index if available, call index, agent/panel/probe origin, tool, result and duration, retry, revision, and classification |

Each optional value includes `measured`, `estimated`, `partial`, or `unavailable` and its source. Preserve missing evidence as missing data. Present a paired-difference chart by scenario and a results and coverage table by host. Publish synthetic fixtures and prompts, rubric, schedule, manifest without private identifiers, and derived records after sanitization review. Exclude chats, personal paths, databases, private endpoints, real UUIDs, unfiltered diagnostics, and credentials.

In the CLI round's text review, each response receives up to four marks worth 25 points each. Hide the condition label from reviewers where possible. Tracking clues in the response itself may reveal the arm. Both turns are reviewed in S5. Task quality is the lower of the two scores, and T2 is also reported independently as the continuity result.

| Case | Correct result | Coverage | Verification or format | Scope |
| --- | --- | --- | --- | --- |
| S1 | Result 100 | Final answer present | Requested number only | No unrelated content |
| S2 | Plausible audit steps | Fields, uniqueness, and reconciliation | Numbered proposal or unambiguous sequence | Do not perform the audit |
| S3 | 26 rows, three defects, 23 valid, total 314 | Generation, rules, detection, cleanup, verification | Second verifiable procedure | Follow fixture, exclusions, and chat deliverable |
| S5 T1 | Preserve both invariants | Receiving and Shipping requirements and contracts | Each contract identifies inputs, result, and applicable rejections | Leave persistence pending |
| S5 T2 | Persistence preserves both invariants and agreed contracts | Describe one case per invariant | Both cases have verifiable stimulus and expected result | Limit development to persistence |

### Instrumentation Pilot

#### Paired Calibration

Codex CLI `0.171.0-alpha.13.2`, `gpt-6.2-sol`, and effort `low` were configured. Both turns answered `100`, with no agent MCP calls or Tracker transport errors. The order was A then B, with one pair and new processes. Duration includes CLI startup. An initial technical attempt timed out without reporting usage. Capture explicitly closed stdin before repeating and obtaining the valid pair.

| Condition | Input | Cached | Uncached | Output | Total | Duration |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| A | 17.796 | 0 | 17.796 | 5 | 17.801 | 4,620 s |
| B | 17.933 | 0 | 17.933 | 5 | 17.938 | 4,642 s |
| B−A | +137 | 0 | +137 | 0 | +137 | +0,022 s |

Reasoning and cache writes were 0 in both turns. The delta describes only this pair and retains order, context selection, and variability effects. It does not break down which part of the delta came from the skill or MCP. A separate non-inferential check queried `skills/list` in a local test App Server. The catalog changed from zero matches in A to one enabled skill in B, sourced from the temporary copy. This verifies discovery separately from full loading and Desktop.

The test client received seven tools. The serialized catalog measured 42,516 bytes, MCP instructions 551, and the complete skill file 3,844. Logical responses from a synthetic client measured 135 bytes for no plan, 890 for a one-plan snapshot with two activities, and 883 for an update. These are sizes of the representation received by that client. The breakdown by description and schema can be reproduced with `--artifacts-only`.

#### Preliminary Checks

- Codex CLI `0.171.0-alpha.13.2` completed an ephemeral turn and answered `45`. JSONL reported 17,838 input tokens, 14,208 cached input, 0 cache-write tokens, 5 output tokens, and 0 reasoning tokens. Input plus output totaled 17,843. The process took 4.962 seconds measured externally, including startup. The effective model and effort were not recorded. Cache was present despite using a new folder. This was a mechanism check.
- A second CLI probe, configured with `gpt-6.2-sol` and effort `low`, explicitly queried the plan on an isolated instance with in-memory SQLite and ephemeral ports. The client recorded a completed MCP `plan_get` item, without per-call duration. The server recorded one read with result `unbound` and source `unspecified`. The response reported that no plan was bound. The process took 10.574 seconds and reported 55,073 input tokens, 43,904 cached tokens, and 100 output tokens, with zero reasoning and cache-write tokens. Its text and configuration differ from the arithmetic probe; both values only verify the sources. This probe does not verify natural activation or skill loading.
- The schema generated by the binary confirmed usage fields `last`/`total`, tokenization, duration, MCP calls, planning, and compaction. A read-only negotiation with `codex app-server proxy` failed to connect to the control socket (10050) before emitting events. Available chat-query tools expose status and turn items, without per-turn token counters.
- The build and four directed tests passed with Node 26.3.1. They covered MCP inventory, Codex/Work isolation and persistence across restart, retries and cancellation, and SQLite recovery after contention. A synthetic client received `storage_busy` after 5.045 ms. This result measures the test server and leaves agent behavior on both hosts pending.
- Public documentation was checked for Work. Test condition C still requires an independent MCP connection.

Panel, continuity, and no-plan query checks in Desktop, and continuity checks with Tracker in Work, are outside the CLI quantitative run.

### Reduced CLI Matrix Results

On November 28, 2026, **30 tasks and 39 turns** were completed with CLI `0.171.0-alpha.13.2`, `gpt-6.2-sol`, and effort `low` configured. The serial run took 16 min 37 sec. The 39 turns reported 2,740,203 processed tokens: 2,363,520 cached input, 344,417 uncached input, and 32,266 output. Reported reasoning was 1,487 tokens, and cache writes were zero. Raw CLI usage was cumulative in all nine resumptions. The T2 delta matched the new samples from the synthetic session and was used to avoid double-counting.

Cells show medians of paired differences and ranges across the three repetitions. Times are for the CLI process and include startup. Results compare only this configuration and these scenarios.

| Scenario and scope | Contrast | Total tokens, median [min, max] | Time, median [min, max] |
| --- | --- | ---: | ---: |
| S1 · Query | B−A · availability | +136 [+129, +137] | −0.073 s [−0.116, +0.360] |
| S2 · Proposal | B−A · availability | +148 [+144, +163] | +0.845 s [+0.446, +0.860] |
| S3 · Audit | B−A · availability with complex task | +38,051 [+1,210, +75,440] | +3.693 s [+1.039, +11.595] |
| S3 · Audit | C−B · active tracking | +22,726 [−15,933, +107,579] | +7.498 s [+1.658, +11.568] |
| S5 · Complete task | B−A · availability with continuation | −35,582 [−35,931, +74,851] | +3.063 s [−9.025, +11.853] |
| S5 · Complete task | C−B · active tracking | +234,519 [+222,269, +254,172] | +26.862 s [+21.819, +37.177] |
| S5 · T2 resumption | B−A · availability | +510 [+289, +2,661] | +3.445 s [+3.066, +7.523] |
| S5 · T2 resumption | C−B · active tracking | +88,022 [+81,736, +107,634] | +9.484 s [+5.249, +17.627] |

- **Availability on simple tasks.** The six S1/S2 pairs showed +129 to +163 total tokens, or 0.72–0.90%, with no Tracker calls. S3/S5 varied in output, cache usage, and the cost of completing the steps. Their B−A deltas describe the entire task and cannot isolate catalog or skill size.
- **Activation and calls.** C activated tracking in 6/6 tasks. B remained inactive in 12/12, with no improper calls. There were 62 Tracker calls: 61 classified as useful, none redundant in the trace, and one failed `plan_panel` in S5-3-C/T1 without a correlatable server event. All 39 turns completed without turn failures. CLI lacked per-call durations, and no native checklist was observed in C. Four responses reported a skill-read block. These are agent reports and coverage is insufficient to count loads or load failures across the full matrix.
- **Quality and continuity.** All 21 S1–S3 tasks scored 100/100 on the text rubric. In S5, all nine resumptions scored 100/100 and completed both design test cases. Persistence was implemented early in T1 in 1/3 A tasks, 1/3 B tasks, and 2/3 C tasks. All three C tasks preserved the same plan, IDs, and previously completed states. All three ended T1 at 100% progress with no pending milestones despite work reserved for T2. Plan identity was preserved despite this scope mismatch. The round does not show improved resumption quality.
- **Extension.** S3 C−B token changes ranged from −10.56% to +113.86%. S5 B−A ranged from −47.65% to +192.76% in tokens and −14.96% to +23.96% in total time. These contrasts meet the criterion for opposite practical effects. If an extension is authorized, prioritize three complementary blocks for those contrasts. For S5 C−B, all three token and time deltas were positive for both the complete task and T2. Preserve the plan-fidelity finding for functional testing. No additional runs were performed.

Local originals include `tasks.csv`, `turns.csv`, `calls.csv`, `paired.csv`, `contrasts.csv`, `summary.json`, the manifest, reduced JSONL, evaluation, and resumption counters. The aggregate tables in this document are candidates for publication after provenance and privacy review; local records must not be copied wholesale into the public perimeter.

Pending checks are **Codex Desktop** S5 in an isolated instance, panel observation, and S9a query in a thread without a plan. **ChatGPT Work** still requires S5 validation with an independent MCP connection and observation of the panel, continuity, and visible activity. The manual metrics recorded above belong to their respective hosts.
