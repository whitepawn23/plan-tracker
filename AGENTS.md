# Repository Instructions

- Inspect the implementation and its contracts before editing. Keep changes within the authorized scope and reuse existing dependencies and mechanisms.
- Preserve domain rules, atomicity, history, and compatibility of persisted plans. Read `ARCHITECTURE.md` before changing contracts, persistence, or security boundaries.
- Use synthetic data, test ports, and disposable storage. Do not add secrets, private configuration, operational databases, backups, logs, installed dependencies, or generated artifacts.
- Verify changes with relevant build, contract, transport, persistence, or panel checks. Record what was verified and what remains. Run tests on real hosts only when authorized by scope.
- Review the diff, staged files, and exclusion rules before preparing a commit. Commit, push, publish, or make operational changes only with explicit authorization.
- Keep `README.md` as the product and operations guide, `ARCHITECTURE.md` as the reference for current contracts and decisions, and this file as permanent repository guidance. Keep skill usage instructions in the skill's own file.

## Development Conventions

### Design and Responsibility Boundaries

- Apply SOLID where it serves concrete responsibilities: each module should have one primary reason to change; dependencies between domain, transport, interface, and storage should point through explicit contracts; implementations should be replaceable at boundaries the product actually needs. Add an abstraction only when it solves a justified need; avoid layers and interfaces without a demonstrable purpose.
- Keep deterministic business rules in `src/domain`. The domain owns operation coordination, precondition validation, and invariants; HTTP/MCP adapts inputs and outputs; `src/storage` runs queries and preserves data. Do not duplicate rules across these boundaries.
- Keep shared domain contracts, validation, and transport representation conceptually clear. Do not duplicate types or files when one definition serves those boundaries; do not change a persisted or public contract for organizational convenience.
- Use small, intention-revealing functions, early returns for errors, and union types for distinct result states. Avoid ambiguous positional booleans, accidental shared mutation, duplication, and comments that merely repeat code.
- Extract a module when it has a recognizable responsibility, stable change boundary, and clear dependencies. Line count alone does not justify a split.

### TypeScript, JavaScript, and Names

- Preserve `strict: true`, ESM, and the configured module-resolution modes. Prefer `unknown` over `any`, explicit narrowing, types derived from existing contracts, and `import type` for type-only dependencies. Do not suppress compiler errors without a documented local justification.
- Write modern JavaScript and ESM in `.mjs`; use `async`/`await` and preserve causes when propagating asynchronous errors. Do not turn unexpected errors into success or hide cleanup failures.
- Use `PascalCase` for types, classes, and components; `camelCase` for values, functions, and methods; and `UPPER_SNAKE_CASE` only for truly immutable global constants. Use `kebab-case` filenames that describe their responsibility.
- Keep identifiers, filenames, and technical protocol messages in English. Write code documentation and product documentation in English.
- Avoid magic strings and numbers representing states, contracts, rules, constraints, or configuration. Prefer typed constants and derived types when they preserve a single source of truth.
- Centralize values according to responsibility and scope, using names that express intent and units where relevant. Distinguish functional constraints from operational configuration.
- Do not group unrelated constants in generic global files or replace clear trivial literals. Do not change serialized values or public contracts for refactoring convenience.

### Code Documentation

- Use TSDoc in TypeScript/TSX and JSDoc in JavaScript when it adds purpose, contract, or type information. Begin each module with an English block explaining its responsibility and relevant boundaries.
- Document relevant classes, constructors, interfaces, and types, as well as declared functions, components, custom hooks, and public or private methods. A concise sentence is sufficient for simple declarations. Explain non-obvious parameters and results; include preconditions, invariants, errors, side effects, concurrency, transaction boundaries, and resource lifecycles where relevant.
- Reserve comments inside functions for non-obvious decisions or constraints, especially operation order, retries, cleanup, compatibility, and security. Update or remove comments that contradict behavior.
- Document fixtures and simulations in the file or next to their construction: synthetic data, modeled behavior, limits, and differences from a real host. Name each test for the behavior or invariant it protects; explain only non-obvious setup.
- In scripts and configuration, document purpose, inputs, outputs, file/process effects, and execution conditions. For complex SQL, explain the domain invariant it queries or protects rather than SQL syntax line by line.
- Do not duplicate domain rules already explained in `ARCHITECTURE.md`, operating instructions from `README.md`, or skill usage procedures. Link to or summarize only the context needed by the local maintainer.

### React and Panel

- Keep components focused on composition and presentation. Extract components or hooks when they encapsulate state, lifecycle, host integration, or a cohesive visual region; keep state in the smallest common ancestor coordinating its consumers.
- Name custom hooks with `use`, call hooks only at the top level, and expose a small typed API. Keep visual state in its component; do not make a session hook assume presentation decisions.
- Use `useEffect` to synchronize with external systems and provide symmetric cleanup for listeners, timers, subscriptions, and transports. Include all reactive dependencies. If an effect depends on user action, run that action in its handler; derive render-calculable values during render rather than duplicating them with effects.
- Prefer controlled local state and derived data. Use `useMemo`/`useCallback` when they provide measured benefit or required referential stability. Do not define components inside other components or add global state for data limited to the panel.
- Preserve semantic accessibility: native controls, accessible names, predictable focus, and announced states. Do not introduce SSR, Next.js, server components, or framework APIs the product does not use.
- Consult the local `vercel-react-best-practices` skill selectively for real panel risks (effects, derived state, renders, or bundle size); its Next.js-specific rules do not become product requirements. In reports, distinguish whether Codex listed the skill from whether it was explicitly read or applied; listing alone is not evidence of use.

### Node.js, Errors, Concurrency, and Security

- Keep blocking code out of critical I/O paths unless synchronous APIs are an explicit, contained decision, such as the current `node:sqlite` adapter. Do not retain resources beyond their owner; the owner defines closing, aborting, and error handling.
- Preserve original causes when translating errors. Convert only known cases into domain/protocol errors; do not expose paths, private metadata, SQL, or secrets in responses or diagnostics.
- Define who may change shared state and which revision or idempotency key protects each concurrent operation. Retry only identified transient errors, with a limit and cancellation, and only after leaving the prior transaction.
- Validate data at trust boundaries. Preserve loopback, `Host`, `Origin`, body-size, and context-isolation restrictions. Do not add network access or privileges by default.
- For listeners, connections, timers, streams, and child processes, document ownership and release resources on both success and failure, including partial startup.

### Domain, SQLite, and Persistence

- Use contract types at storage boundaries; validate persisted JSON before returning it to the domain. Convert SQLite values explicitly and check integer ranges before assuming `number` precision.
- Bind SQL values as parameters. Do not interpolate external values into queries; interpolate identifiers only when they are internal, constant, and reviewed.
- Make each transaction boundary visible in the coordinating method. A complete write, its associated selection, and its revision must retain current atomicity and idempotency. Do not `await` while a synchronous transaction is open.
- Separate business rules from the transaction mechanism in a future refactor only if an explicit interface can preserve atomic ordering. The SQLite adapter owns connections, migrations, queries, row conversion/validation, and engine errors; those responsibilities may be split internally when a concrete change boundary justifies it and transaction guarantees remain intact.
- Keep migrations incremental and preserve existing data and history. Document the invariant implemented by queries involving JSON, ordering/pagination, or security restrictions.

### Tests, Scripts, and Organization

- Organize tests by type and responsibility: unit tests for pure domain rules; integration tests for MCP, transactions, migrations, and persistence; transport tests for listeners and lifecycle; browser tests for visible panel interactions. Isolate fixtures and helpers by suite and do not share mutable state between cases.
- Each test verifies an observable outcome and an invariant. SQLite tests use temporary or in-memory databases; transport tests use system-assigned ports; browser simulations identify the host API they represent. No test connects to a real service unless explicitly authorized.
- Keep build and packaging scripts under `scripts/`; benchmark scripts and reproducible summaries belong under `scripts/benchmarks/` if an approved reorganization places them there. Keep outputs under ignored `dist/` or other ignored directories and never version them accidentally.
- Do not combine unit, integration, and browser suites in one file when their fixtures, resources, or failure causes are independent. Split by demonstrable responsibility, not line-count thresholds.
- Before accepting a reorganization, update `tsconfig*.json`, `package.json` scripts, relative imports/fixture paths, references in `README.md` and `ARCHITECTURE.md`, build/staging/benchmark scripts, `.gitignore`, and any packaging file selection together. Verify that packaging still includes only its intended public artifacts.
- For code changes, run the build and tests affected by the changed boundary. No new dependencies are needed for these checks; use the tools already declared. Do not repeat recent functional checks for documentation-only changes that do not affect them.
