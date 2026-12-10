# Plan Tracker Architecture

Plan Tracker is the product's commercial name. `agent-plan-tracker`, the MCP Apps URI, and tool names are stable technical identifiers.

The product shares its domain and persistence across hosts. The server is authoritative for state and progress. The panel consumes reads, and selecting a plan in the panel is independent of activating a plan.

## Components

A Node.js process serves MCP Streamable HTTP through two IPv4 loopback listeners. Both share the domain, SQLite, and the MCP Apps panel resource. Each entry has its own route and resolves its context independently.

| Entry | Default address | Context |
| --- | --- | --- |
| ChatGPT Work | `http://127.0.0.1:8787/mcp` | HMAC-SHA256 of the `openai/session` metadata. |
| Codex | `http://127.0.0.1:18787/codex/mcp` | HMAC-SHA256 of `codex:v1`, a NUL byte, and `_meta.threadId`. The derived key has the `codex:v1:` prefix. This entry is explicitly enabled. |

[Transport](src/server/http.ts) · [Context resolution](src/server/context.ts) · [Domain](src/domain/plan-store.ts) · [Persistence](src/storage/sqlite.ts) · [Panel](src/ui/panel.tsx)

## Consumer Integration

- **ChatGPT Work:** uses the Work entry and `openai/session` metadata to derive a context. During local development, a compatible tunnel can connect the remote host to the loopback listener. This repository does not define or provide a public MCP URL.
- **Codex:** uses the Codex entry and `_meta.threadId` to derive a thread context. Configure the local connection in Codex and explicitly enable the entry.

Session and thread metadata isolate state; they do not identify or authorize the person using the host. The server does not implement user authentication or per-tool authorization. Distributing the code, plugin, or skill does not mean a public MCP service exists or that the runtime can safely be exposed to the Internet.

## MCP Contracts

| Tool | Purpose |
| --- | --- |
| `plan_get` | Reads the active plan or the plan specified by UUID. The panel can send its known revision and request the navigation catalog. |
| `plan_list` | Lists plans in the context with pagination. |
| `plan_create` | Creates and selects a plan with up to 20 initial root activities and up to 20 subactivities per parent. |
| `plan_activate` | Selects an earlier plan from the same context. Uses the selection revision and an operation ID. |
| `plan_update` | Applies an ordered batch of up to 20 changes to the active plan. Uses `expectedRevision` and `operationId`. If `planId` is omitted, it also uses `expectedSelectionRevision`. |
| `plan_history` | Reads confirmed revisions with pagination. Use an explicit UUID to keep the same target if selection changes. |
| `plan_panel` | Opens the plan's panel. Selecting a different plan changes the view; activation requires `plan_activate`. |

Content and selection revisions advance independently. An in-progress activity prevents switching plans. If work remains unfinished, switching requires `replaceUnfinished: true` after an explicit decision. Activating the already-active plan does not create revisions.

Activities have six statuses. Multiple executable activities can be in progress in the same plan. Read their statuses from `activities`. For compatibility, `currentActivityId` points to the first executable activity in progress in plan order, or is null when none is in progress. Blocked and deferred statuses require a reason. Terminal activities can be explicitly reopened when appropriate. A root can receive a pending subactivity in any state. When the first subactivity is added, the root becomes a group, its previous executable state is preserved in history, and any active work must be assigned to an executable activity. Changing the title or description of a completed executable activity returns it to pending. Relationships are preserved, and reordering covers every member of the corresponding group.

The server derives status and progress for activities with children. `set_status` and `reopen_activity` on those activities return `derived_status`. Overall progress counts completed root activities. A parent's progress counts its completed subactivities. Both exclude cancelled items from the total and return 0% when no items can be counted. [Schemas](src/domain/contracts.ts) · [Hierarchy and progress](src/domain/activity-hierarchy.ts)

The panel catalog queries only navigation fields. SQLite applies the cursor and limit using active-first, creation-date-descending, then UUID-descending order. The selection revision invalidates cursors after selection changes. The server checks access and revision before materializing a snapshot when the revision matches. Automatically following the active plan requires comparing its UUID as well as its revision. Different plans can have the same revision number.

The panel consumes `ui://agent-plan-tracker/v6/panel.html` and validates data with shared schemas. It can render the authorized snapshot from the opening `plan_panel` result. If it cannot refresh that opening snapshot, it keeps the snapshot visible with a refresh notice until a read succeeds or the user changes the selection. Polling pauses when the panel is hidden or closed. Preferences use private widget state when the host supports it, with in-memory state as a fallback. Retention across conversations depends on the host and is not part of SQLite.

An authorized Work `plan_panel` response includes the conversation catalog, a signed opening reference, and an opaque `refreshHandle`. If normal polling cannot recover the opening chat's catalog, the panel sends the opening plan and signature as `navigationReference` on `plan_get` to follow the active plan or read a plan selected from the catalog. A saved opening reference remains valid across restarts until it expires. Older panels can still refresh one plan through the existing `planId` handle or signed reference. Connectors that filter `navigationReference` require a schema refresh to support scoped navigation. Manual reference recovery uses its separate read path.

## Persistence

SQLite stores the HMAC key, associations, selections, and revisions together with their operations and snapshots. The current schema is **2**. Migration from v1 preserves plans and revisions and initializes selection to 0 in associated contexts. A partial unique index protects the active plan per context.

`BEGIN IMMEDIATE` protects writes. Batches are applied atomically. A rejected operation or idempotent retry does not add a content revision. Reuse `operationId` only to retry the exact same request. After a conflict, `storage_busy`, or uncertain result, reread and reconcile before retrying. On `derived_status`, remove parent status changes from the batch and resend valid changes with a new operation ID.

During normal service, SQLite's `busy_timeout` waits 10 ms for a lock. On write contention, the server can retry the complete operation outside the transaction, with 25 ms, 50 ms, and then up to 100 ms between attempts. The retry-start budget is 5 seconds with up to 32 waiting operations across both entries. HTTP duration can also include the final attempt and response delivery. If SQLite opened a transaction, retry only after rollback succeeds. Keep the operation ID. When the budget or queue limit is exhausted, return `storage_busy`. HTTP or service shutdown cancels pending retries. A client-side cancellation that does not close the transport request does not cancel the server write.

If `ROLLBACK` fails and SQLite remains in a transaction, the adapter immediately invalidates the shared connection, including history and catalog reads. Both entries stop accepting requests, and the server performs an orderly shutdown to cancel retries and release transports, listeners, and SQLite. The `AggregateError` preserves both causes and prevents automatic retry of the affected write. When diagnostics are enabled, `storage_rollback_failed` records SQLite error codes when available. If the transaction already ended, the usual error handling remains. Transaction termination alone does not establish that storage is available.

## Security and Scope

- Use synthetic data. The server has no application authentication or authorization. HMAC separates contexts and avoids storing host identifiers in clear text, although a client with direct access can construct its own metadata.
- Both listeners use loopback and validate `Host` and `Origin`. Cross-entry routes return 404, and Codex also requires loopback on the socket. Public service deployment would require identity and authorization controls that are not part of this runtime.
- Optional Work proxy mTLS requires a trusted ingress to overwrite client identity headers. At startup the runtime validates the pinned OpenAI intermediate. On requests it verifies the forwarded certificate and exact connector DNS SAN. This authenticates the connector infrastructure. Use network isolation to restrict access to the proxy listener.
- `manualReference` permits only exceptional read-only retrieval of a Work snapshot by UUID from the panel, even without Work context. It can resolve a plan from another Work context, but does not grant history, writes, activation, or catalog access; unrelated Codex resources remain hidden. Codex rejects `manualReference` and restricts plans to the thread.
- The server issues opening references and UUID handles only after a context-scoped Work read. Each signature binds the plan UUID, owning context, and an eight-hour expiry. `panelReadGrant` and handles used as `planId` authorize only the opening snapshot. A valid `navigationReference` authorizes the catalog and snapshot reads in its original Work context. It cannot authorize manual references, history, writes, activation, or Codex reads. The Work listener retains up to 4096 handles in memory, evicting the oldest when full. A server restart invalidates outstanding handles. The owner and signing key remain on the server.
- The shared HTTP body limit is 2,856,960 bytes and returns 413 when exceeded. It includes the budget for the largest creation payload in JSON plus MCP framing. Protect the database and backups as private data because they contain the HMAC key.
- When diagnostics are enabled, each listener derives HMAC labels using its own random key, discarded on restart. Events from one context remain correlated within that listener and process without an in-memory label directory.
- Diagnostic `plan_get` sources distinguish ordinary panel reads (`panel`), catalog-scoped reads (`panel-navigation`), signed fallback reads (`panel-grant`), and manual UUID recovery (`panel-manual`). The panel's advanced settings show whether it received a signed reference and whether its latest signed refresh succeeded. Diagnostics omit reference values.
- Work plans are scoped to the Work session context, and Codex plans to the Codex thread context. The panel's `manualReference` option is a narrow exception for retrieving a known Work snapshot by UUID. It grants no writes, activation, history, or catalog access and cannot cross into Codex. These context boundaries do not authenticate users; any multi-user service requires per-user authentication and authorization.

## Identity and compatibility

The MCP server and panel use the runtime version from [package.json](package.json). The host package uses the independent version in [plugin/plugin.json](plugin/plugin.json) and includes the [tracking skill](plugin/skills/track-agent-execution/SKILL.md).

The MCP protocol version is negotiated. The server and panel share functional schemas. Change the panel resource URI only for an incompatible UI resource or data contract. Saved v4 and v5 tool results can still load the panel from their original URI. Change the SQLite schema version only through a migration.
