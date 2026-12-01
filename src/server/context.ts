/**
 * Resolves untrusted MCP metadata to opaque context keys. HMAC keys
 * separate Work and Codex without persisting host identifiers in plaintext.
 */
import { createHmac } from "node:crypto";
import { PlanError } from "../domain/plan-error.js";
import { PlanErrorCode } from "../domain/plan-error.js";

/** Transport entry whose context key is resolved. */
export type McpEntry = "work" | "codex";

/** Legacy input limit for context metadata, measured in UTF-16 code units. */
const maxContextLength = 1024;
/** Versioned namespace that prevents collisions between Work and Codex contexts. */
const codexNamespace = "codex:v1";
/** Work host MCP metadata name; part of the input contract. */
const workSessionMetadataKey = "openai/session";
/** Metadata name that identifies the Codex thread in MCP requests. */
const codexThreadMetadataKey = "threadId";
/** Current HMAC algorithm for deriving isolated context keys. */
const CONTEXT_HMAC_ALGORITHM = "sha256";

/** Determines whether a manual read-only reference is allowed for Work. */
export function allowsWorkManualReference(owner?: string): boolean {
  return !owner?.startsWith(`${codexNamespace}:`);
}

/**
 * Validates host metadata and derives the opaque isolation key.
 * Work allows a missing session to preserve unbound reads; Codex requires
 * `threadId`, rejects Work metadata, and uses its own namespace.
 * @param entry Entry whose context rule is applied.
 * @param metadata Untrusted MCP metadata from the current request.
 * @param secret Private key shared by the SQLite adapter.
 * @returns HMAC key, or `undefined` when Work has no session.
 * @throws PlanError for missing or invalid Codex metadata.
 */
export function resolveContext(entry: McpEntry, metadata: Record<string, unknown> | undefined, secret: Buffer) {
  const hmac = createHmac(CONTEXT_HMAC_ALGORITHM, secret);
  if (entry === "work") {
    const session = metadata?.[workSessionMetadataKey];
    return typeof session === "string" && session.length > 0 && session.length <= maxContextLength
      ? hmac.update(session).digest("hex")
      : undefined;
  }

  if (metadata && Object.hasOwn(metadata, workSessionMetadataKey)) {
    throw new PlanError(PlanErrorCode.ContextInvalid, "Codex context cannot contain openai/session.");
  }
  if (!metadata || !Object.hasOwn(metadata, codexThreadMetadataKey)) {
    throw new PlanError(PlanErrorCode.ContextRequired, "Codex thread context is required.");
  }
  const threadId = metadata[codexThreadMetadataKey];
  if (typeof threadId !== "string" || threadId.length > maxContextLength || !threadId.trim() || /[\uD800-\uDFFF]/u.test(threadId)) {
    throw new PlanError(PlanErrorCode.ContextInvalid, "Codex threadId must be a nonblank Unicode string of at most 1024 UTF-16 code units.");
  }
  return `${codexNamespace}:${hmac.update(`${codexNamespace}\0`).update(threadId).digest("hex")}`;
}
