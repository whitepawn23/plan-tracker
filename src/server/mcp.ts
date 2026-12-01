import { createHmac, randomBytes } from "node:crypto";
import { isSqliteContention, RetryableSqliteContention } from "../storage/sqlite.js";
import { readFileSync } from "node:fs";
import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { OpenAIUiToolMetadataSchema } from "@openai/mcp-extensions/server";
import { z } from "zod";
import { activateInput, activateOutput, createInput, getInput, historyInput, historyOutput, listInput, listOutput, lookupOutput, panelInput, planSchema, updateInput } from "../domain/contracts.js";
import { PlanError } from "../domain/plan-error.js";
import { PlanErrorCode } from "../domain/plan-error.js";
import { PlanStore } from "../domain/plan-store.js";
import { allowsWorkManualReference, resolveContext, type McpEntry } from "./context.js";
import { createWriteRetry, type WriteRetry } from "./write-retry.js";

/** Adapta contratos del dominio a herramientas, recurso y errores del protocolo MCP. */
export { createWriteRetry } from "./write-retry.js";

const packageMetadataSchema = z.object({ version: z.string() });
const { version } = packageMetadataSchema.parse(JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")));
const panelUri = "ui://agent-plan-tracker/v4/panel.html";
const panelMimeType = "text/html;profile=mcp-app";
/** Longitud de la clave efímera que firma etiquetas diagnósticas, en bytes. */
const DIAGNOSTIC_HMAC_KEY_BYTES = 32;
/** Algoritmo que conserva la derivación HMAC de etiquetas diagnósticas vigente. */
const HMAC_ALGORITHM = "sha256";
/** Prefijo local que distingue etiquetas diagnósticas de valores ausentes. */
const DIAGNOSTIC_LABEL_PREFIX = "context-";
/** Longitud visible de la etiqueta HMAC, en caracteres hexadecimales. */
const DIAGNOSTIC_LABEL_HEX_LENGTH = 24;
const panelMetadata = OpenAIUiToolMetadataSchema.parse({ entrypoints: [{ type: "thread" }] });
const planOutput = z.strictObject({ plan: planSchema });

/** Instrucciones compartidas del servidor para registrar trabajo sintético. */
const instructions = [
  "Track execution when work has distinct milestones or checks, including complex work with text deliverables. Skip simple requests and proposals for future work.",
  "Use synthetic task data only. Start with plan_get({}) and reuse a matching plan. Use track-agent-execution for the tracking workflow when available.",
  "Use the revisions returned by the server, reuse operation IDs only for exact retries, and reconcile saved state after recoverable errors.",
].join("\n");

/** Construye una respuesta MCP exitosa con contenido legible y estructurado. */
function success(structuredContent: Record<string, unknown>, text: string): CallToolResult {
  return { content: [{ type: "text", text }], structuredContent };
}

/** Aclara la propiedad del seguimiento cuando el servidor opera en Codex. */
const codexInstructions = "In Codex, the primary agent uses plan_* for tracked execution without a duplicate update_plan checklist.";

/**
 * Crea una fábrica MCP aislada por entrada HTTP. `run` resuelve contexto para
 * cada llamada, informa solo etiquetas efímeras y traduce errores conocidos;
 * los fallos inesperados se propagan al transporte.
 */
export function createProbe(panelHtml: string, store: PlanStore, secret: Buffer, retryWrite: WriteRetry,
  log?: (line: string) => void, entry: McpEntry = "work") {
  const diagnosticKey = log ? randomBytes(DIAGNOSTIC_HMAC_KEY_BYTES) : undefined;

  /** Resuelve el contexto de esta llamada y limita traducciones a errores conocidos. */
  async function run(tool: string, source: string, metadata: Record<string, unknown> | undefined,
    handler: (context?: string) => { response: CallToolResult; outcome: string; revision?: number },
    write = false,
  ): Promise<CallToolResult> {
    let label = "absent";
    /** Emite diagnóstico sin metadatos originales; la etiqueta no sobrevive al proceso. */
    const report = (outcome: string, revision?: number) => {
      log?.(JSON.stringify({ at: new Date().toISOString(), tool, source, entry, session: label, outcome, revision }));
    };

    try {
      const context = resolveContext(entry, metadata, secret);
      if (diagnosticKey && context) {
        label = DIAGNOSTIC_LABEL_PREFIX + createHmac(HMAC_ALGORITHM, diagnosticKey).update(context)
          .digest("hex").slice(0, DIAGNOSTIC_LABEL_HEX_LENGTH);
      }
      const { response, outcome, revision } = write
        ? await retryWrite(() => handler(context))
        : handler(context);
      report(outcome, revision);
      return response;
    } catch (error) {
      const problem = error instanceof RetryableSqliteContention || isSqliteContention(error)
        ? new PlanError(PlanErrorCode.StorageBusy, "Storage is temporarily busy. Reload and reconcile the current state before retrying.")
        : error;
      if (!(problem instanceof PlanError)) throw error;
      report(problem.code, problem.revision);
      return {
        isError: true,
        content: [{ type: "text", text: `${problem.code}: ${problem.message}` }],
        structuredContent: { code: problem.code, ...(problem.revision && { revision: problem.revision }) },
      };
    }
  }

  /** Registra contratos MCP y handlers que comparten el contexto de esta entrada. */
  return function createMcpServer() {
    const server = new McpServer({ name: "agent-plan-tracker", version }, {
      instructions: entry === "codex" ? `${instructions}\n${codexInstructions}` : instructions,
    });
    const readOnly = { readOnlyHint: true, openWorldHint: false };
    const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

    server.registerResource("plan-panel", panelUri, { mimeType: panelMimeType }, async () => ({
      contents: [{ uri: panelUri, mimeType: panelMimeType, text: panelHtml }],
    }));

    server.registerTool("plan_create", {
      title: "Crear plan de trabajo",
      description: "Create and select a plan for independent synthetic work, optionally with one level of subactivities. Use plan_get first. Reuse the active plan for the same objective. Use the current expectedSelectionRevision when switching and replaceUnfinished only after an explicit decision.",
      inputSchema: createInput, outputSchema: planOutput, annotations: write,
    }, (input, ctx) => run("plan_create", "agent", ctx.mcpReq._meta, (context) => {
      const { plan, replayed } = store.create(input, context);
      return { response: success({ plan }, `Plan created. Reference ${plan.planId}. Revision ${plan.revision}.`),
        outcome: replayed ? "replayed" : "accepted", revision: plan.revision };
    }, true));

    server.registerTool("plan_update", {
      title: "Actualizar plan de trabajo",
      description: "Update the existing plan at real milestones. Include parentActivityId to add or reorder subactivities. Never use set_status on an activity with children. The server derives its state from its subactivities. For deliberate postponement use deferred with deferredReason. Include a specific description for each new activity. Apply the changes together against the latest revision.",
      inputSchema: updateInput, outputSchema: planOutput, annotations: write,
    }, (input, ctx) => run("plan_update", "agent", ctx.mcpReq._meta, (context) => {
      const { plan, replayed } = store.update(input, context);
      return { response: success({ plan }, `Revision ${plan.revision}. ${plan.progressPercent}% complete.`),
        outcome: replayed ? "replayed" : "accepted", revision: plan.revision };
    }, true));

    /** Comparte lectura de plan entre get y panel, conservando controles de acceso. */
    function read(selector: z.infer<typeof getInput>, context?: string) {
      if (entry === "codex" && selector.manualReference) {
        throw new PlanError(PlanErrorCode.ManualReferenceUnsupported, "Manual reference lookup is unavailable in Codex.");
      }
      const panel = selector.view === "panel";
      const output = store.lookup(selector.planId, context, selector.knownRevision,
        panel && selector.includePlans, panel && selector.manualReference ? allowsWorkManualReference : undefined);
      const { result } = output;
      const revision = result.status === "snapshot" ? result.plan.revision
        : result.status === "unchanged" ? result.revision : undefined;
      return { response: success(output, revision === undefined
        ? result.status === "no_active" ? "This conversation has plans but no active plan." : "No plan is associated."
        : `Plan revision ${revision}.`), outcome: result.status, revision };
    }

    server.registerTool("plan_get", {
      title: "Recuperar plan de trabajo",
      description: "Read the active plan before working. Use planId to read another plan from this conversation without activating it.",
      inputSchema: getInput, outputSchema: lookupOutput, annotations: readOnly,
      _meta: { ui: { visibility: ["model", "app"] } },
    }, (input, ctx) => run("plan_get", input.view ?? "unspecified", ctx.mcpReq._meta,
      (context) => read(input, context)));

    server.registerTool("plan_list", {
      title: "Listar planes de la conversación",
      description: "List this conversation's plan summaries, active first. Pass nextCursor unchanged for the next page.",
      inputSchema: listInput, outputSchema: listOutput, annotations: readOnly,
    }, (input, ctx) => run("plan_list", "agent", ctx.mcpReq._meta, (context) => {
      const page = store.list(input, context);
      return { response: success(page, `Returned ${page.plans.length} plans.`), outcome: "read" };
    }));

    server.registerTool("plan_activate", {
      title: "Activar plan de trabajo",
      description: "Select an existing plan in this conversation without changing activities or their history. Use the latest expectedSelectionRevision for a switch.",
      inputSchema: activateInput, outputSchema: activateOutput, annotations: write,
    }, (input, ctx) => run("plan_activate", "agent", ctx.mcpReq._meta, (context) => {
      const selection = store.activate(input, context);
      return { response: success(selection, `Selected plan ${selection.planId}.`), outcome: "selected" };
    }, true));

    server.registerTool("plan_history", {
      title: "Consultar historial del plan",
      description: "Read the active plan's activity revisions or pass planId for another plan in this conversation. Pass nextCursor unchanged to continue.",
      inputSchema: historyInput, outputSchema: historyOutput, annotations: readOnly,
    }, (input, ctx) => run("plan_history", "agent", ctx.mcpReq._meta, (context) => {
      const page = store.history(input, context);
      return { response: success(page, `Returned ${page.entries.length} plan revisions.`), outcome: "read" };
    }));

    server.registerTool("plan_panel", {
      title: "Panel del plan de trabajo",
      description: "Present the existing plan when starting visible tracking or when asked to show progress. Open the view once per tracking session. Pass a known plan reference to show a specific plan in the current conversation.",
      inputSchema: panelInput, outputSchema: lookupOutput, annotations: readOnly,
      _meta: { ui: { resourceUri: panelUri, visibility: ["model", "app"] }, "openai/ui": panelMetadata },
    }, (input, ctx) => run("plan_panel", "entrypoint-or-inline", ctx.mcpReq._meta,
      (context) => read(input, context)));

    return server;
  };
}
