# Repository Instructions

Inspect the implementation and its contracts before editing. Keep changes within the authorized scope. Read [ARCHITECTURE.md](ARCHITECTURE.md) before changing a contract, persistence, or a security boundary. Preserve domain rules, atomicity, history, and compatibility with persisted plans.

Use synthetic data, ephemeral test ports, and disposable storage. Keep secrets, private configuration, databases, backups, logs, installed dependencies, and generated artifacts out of version control. Run checks on a real host only when explicitly authorized. Review the diff, staging area, and exclusions before preparing a commit. Commit, push, publish, or make operational changes only with explicit authorization.

[README.md](README.md) is the product guide. [ARCHITECTURE.md](ARCHITECTURE.md) owns current contracts and design decisions. Keep agent workflow instructions in the skill source. Write code documentation, product documentation, and technical identifiers in English.

## Code and boundaries

- Keep domain rules and write coordination in `src/domain`, transport adaptation in HTTP/MCP, and queries, migrations, and row validation in `src/storage`. Add an abstraction only when it solves a concrete problem.
- Preserve strict TypeScript and ESM. Narrow `unknown`, use `import type`, and derive types and constants from the contract that owns them. Preserve serialized values. Use PascalCase for types and components, camelCase for values, and kebab-case for filenames.
- Use concise TSDoc or JSDoc for module responsibilities, declarations, and non-obvious contracts. Explain invariants, transaction and resource lifetimes, and failure behavior where relevant. Avoid comments that restate code or other documentation.
- Validate input at trust boundaries. Preserve loopback, Host, Origin, body-size, and context restrictions. Preserve error causes and avoid exposing sensitive diagnostics. Close resources on shutdown and partial startup. Keep blocking calls off critical I/O paths except where explicitly bounded, as in the SQLite adapter.

## Persistence and concurrency

- Bind SQL values. Use interpolation only for reviewed internal identifiers. Validate persisted JSON and integer ranges at the storage boundary.
- Keep each transaction visible in its coordinator. A write, its selection, and its revision must retain their existing atomicity and idempotency. Never await inside a synchronous transaction.
- Use revisions and operation IDs to coordinate concurrent mutations. Retry only known transient failures outside the previous transaction, with a limit and cancellation.
- Keep migrations incremental and preserve existing plans and history. Explain domain invariants behind non-obvious queries.

## React panel

- Keep state with its nearest owner. Extract components or hooks for coherent presentation or lifecycle responsibilities. Derive values in render and handle user actions in event handlers. Use effects for external synchronization with complete dependencies and symmetric cleanup.
- Use stable references where required for correctness or measured performance. Preserve semantic controls, accessible names, predictable focus, and announced states. Keep the existing client-side rendering architecture.
- Consult the local Vercel React skill selectively for effects, state, rendering, or bundle risks. Its Next.js rules do not apply here. Report whether the skill was actually read or applied when relevant.

## Verification and packaging

- Run the build and affected checks for code changes. Separate unit, integration, transport, and browser checks by responsibility. Use synthetic fixtures with isolated state and describe what host simulations represent.
- Keep scripts under `scripts/`, benchmark tools under `scripts/benchmarks/`, and outputs under ignored `dist/`. When moving build or test inputs, update scripts, TypeScript configuration, imports, packaging, and documentation together. Verify that packages select only their intended public files.
- Review documentation changes against current commands and contracts. Avoid re-running functional suites for edits that do not affect them.
