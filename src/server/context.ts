/**
 * Resuelve metadatos MCP no confiables a claves opacas de contexto. Las claves
 * HMAC separan Work y Codex sin persistir identificadores del host en claro.
 */
import { createHmac } from "node:crypto";
import { PlanError } from "../domain/plan-error.js";
import { PlanErrorCode } from "../domain/plan-error.js";

/** Entrada de transporte cuya clave de contexto se resuelve. */
export type McpEntry = "work" | "codex";

/** Límite de entrada heredado para metadatos de contexto en unidades UTF-16. */
const maxContextLength = 1024;
/** Namespace versionado que evita colisiones entre contextos Work y Codex. */
const codexNamespace = "codex:v1";
/** Nombre de metadato MCP del host Work; forma parte del contrato de entrada. */
const workSessionMetadataKey = "openai/session";
/** Nombre de metadato que identifica el hilo Codex en solicitudes MCP. */
const codexThreadMetadataKey = "threadId";
/** Algoritmo HMAC vigente para derivar claves aisladas de contexto. */
const CONTEXT_HMAC_ALGORITHM = "sha256";

/** Decide si una referencia manual de solo lectura es admisible para Work. */
export function allowsWorkManualReference(owner?: string): boolean {
  return !owner?.startsWith(`${codexNamespace}:`);
}

/**
 * Valida metadatos del host y deriva la clave opaca de aislamiento.
 * Work admite sesión ausente para conservar lecturas sin asociación; Codex
 * exige `threadId`, rechaza el metadato de Work y aplica un namespace propio.
 * @param entry Entrada cuya regla de contexto se aplica.
 * @param metadata Metadatos MCP no confiables de la solicitud actual.
 * @param secret Clave privada compartida del adaptador SQLite.
 * @returns Clave HMAC, o `undefined` si Work no tiene sesión.
 * @throws PlanError por metadatos Codex ausentes o inválidos.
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
