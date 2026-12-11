import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { isSqliteContention, RetryableSqliteContention } from "../storage/sqlite.js";
import { readFileSync } from "node:fs";
import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { OpenAIUiToolMetadataSchema } from "@openai/mcp-extensions/server";
import { z } from "zod";
import { activateInput, activateOutput, createInput, getInput, historyInput, historyOutput, listInput, listOutput, lookupOutput, panelInput, panelOutput, planSchema, updateInput } from "../domain/contracts.js";
import { PlanError } from "../domain/plan-error.js";
import { PlanErrorCode } from "../domain/plan-error.js";
import { PlanStore } from "../domain/plan-store.js";
import { allowsWorkManualReference, resolveContext, type McpEntry } from "./context.js";
import { issuePanelReadGrant, verifyPanelReadGrant } from "./panel-read-grant.js";
import { createWriteRetry, type WriteRetry } from "./write-retry.js";

/** Adapts domain contracts to MCP tools, resources, and protocol errors. */
export { createWriteRetry } from "./write-retry.js";

const packageMetadataSchema = z.object({ version: z.string() });
const { version } = packageMetadataSchema.parse(JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")));
const panelUri = "ui://agent-plan-tracker/v6/panel.html";
const panelResources = [["plan-panel", panelUri], ["plan-panel-v4", "ui://agent-plan-tracker/v4/panel.html"],
  ["plan-panel-v5", "ui://agent-plan-tracker/v5/panel.html"]] as const;
const panelMimeType = "text/html;profile=mcp-app";
/** Bounds retained panel openings across MCP requests for this listener. */
const maxPanelHandles = 4096;
type PanelHandle = { planId: string; grant: string };
/** Length in bytes of the ephemeral key used to sign diagnostic labels. */
const DIAGNOSTIC_HMAC_KEY_BYTES = 32;
/** HMAC algorithm used for current diagnostic label derivation. */
const HMAC_ALGORITHM = "sha256";
/** Local prefix that distinguishes diagnostic labels from absent values. */
const DIAGNOSTIC_LABEL_PREFIX = "context-";
/** Visible HMAC label length in hexadecimal characters. */
const DIAGNOSTIC_LABEL_HEX_LENGTH = 24;
const panelMetadata = OpenAIUiToolMetadataSchema.parse({ entrypoints: [{ type: "thread" }] });
const planOutput = z.strictObject({ plan: planSchema });

/** Shared server instructions for tracking synthetic work. */
const instructions = [
  "Save requested work plans with concrete stages even when execution starts later. Keep new activities pending until work starts. Track execution when work has distinct milestones or checks, including complex work with text deliverables. Skip simple requests, exploratory outlines, and requests to keep the plan only in chat.",
  "Use synthetic task data only. Start with plan_get({}) and reuse a matching plan. Use track-agent-execution for the tracking workflow when available.",
  "On supported hosts, open plan_panel for the first visible plan and reuse the panel for later plans. For status-only requests, open it only if asked.",
  "Write plan content in the user's language unless they explicitly request another language. Preserve non-English and non-Latin text exactly as supplied.",
  "Use the revisions returned by the server, reuse operation IDs only for exact retries, and reconcile saved state after recoverable errors.",
].join("\n");

/** Builds an MCP success response with readable and structured content. */
function success(structuredContent: Record<string, unknown>, text: string): CallToolResult {
  return { content: [{ type: "text", text }], structuredContent };
}

/** Clarifies ownership of tracking when the server runs in Codex. */
const codexInstructions = "In Codex, the primary agent uses plan_* for tracked execution without a duplicate update_plan checklist.";

/**
 * Creates an MCP factory isolated per HTTP entry. `run` resolves context for
 * each call, reports only ephemeral labels, and translates known errors;
 * unexpected failures propagate to the transport.
 */
export function createProbe(panelHtml: string, store: PlanStore, secret: Buffer, retryWrite: WriteRetry,
  log?: (line: string) => void, entry: McpEntry = "work") {
  const diagnosticKey = log ? randomBytes(DIAGNOSTIC_HMAC_KEY_BYTES) : undefined;
  const panelHandles = new Map<string, PanelHandle>();

  /** The connector already accepts UUIDs, even if it filters the newer grant argument. */
  function panelHandle(selector: z.infer<typeof getInput>) {
    if (entry === "work" && selector.view === "panel" && selector.planId
      && !selector.manualReference && !selector.panelReadGrant && !selector.navigationReference) return panelHandles.get(selector.planId);
    return undefined;
  }

  /** Resolves this call's context and limits translation to known errors. */
  async function run(tool: string, source: string, metadata: Record<string, unknown> | undefined,
    handler: (context?: string) => { response: CallToolResult; outcome: string; revision?: number },
    write = false,
  ): Promise<CallToolResult> {
    let label = "absent";
    /** Emits diagnostics without original metadata; the label does not survive the process. */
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

  /** Registers MCP contracts and handlers that share this entry's context. */
  return function createMcpServer() {
    const server = new McpServer({ name: "agent-plan-tracker", version }, {
      instructions: entry === "codex" ? `${instructions}\n${codexInstructions}` : instructions,
    });
    const readOnly = { readOnlyHint: true, openWorldHint: false };
    const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

    // Saved tool results can still reference the previous resource URI.
    for (const [name, uri] of panelResources) {
      server.registerResource(name, uri, { mimeType: panelMimeType }, async () => ({
        contents: [{ uri, mimeType: panelMimeType, text: panelHtml }],
      }));
    }

    server.registerTool("plan_create", {
      title: "Create work plan",
      description: "Create and select a plan for independent synthetic work, optionally with one level of subactivities. Use plan_get first. Reuse the active plan for the same objective. Use the current expectedSelectionRevision when switching and replaceUnfinished only after an explicit decision.",
      inputSchema: createInput, outputSchema: planOutput, annotations: write,
    }, (input, ctx) => run("plan_create", "agent", ctx.mcpReq._meta, (context) => {
      const { plan, replayed } = store.create(input, context);
      return { response: success({ plan }, `Plan created. Reference ${plan.planId}. Revision ${plan.revision}.`),
        outcome: replayed ? "replayed" : "accepted", revision: plan.revision };
    }, true));

    server.registerTool("plan_update", {
      title: "Update work plan",
      description: "Update the existing plan at real milestones. Multiple executable activities can be in progress together. Include parentActivityId to add or reorder subactivities. Never use set_status on an activity with children. The server derives its state from its subactivities. For deliberate postponement use deferred with deferredReason. Include a specific description for each new activity. Apply the changes together against the latest revision.",
      inputSchema: updateInput, outputSchema: planOutput, annotations: write,
    }, (input, ctx) => run("plan_update", "agent", ctx.mcpReq._meta, (context) => {
      const { plan, replayed } = store.update(input, context);
      return { response: success({ plan }, `Revision ${plan.revision}. ${plan.progressPercent}% complete.`),
        outcome: replayed ? "replayed" : "accepted", revision: plan.revision };
    }, true));

    /** Shares plan reading between get and panel while preserving access checks. */
    function read(selector: z.infer<typeof getInput>, context?: string, openingPanel = false, handle?: PanelHandle) {
      if (entry === "codex" && selector.manualReference) {
        throw new PlanError(PlanErrorCode.ManualReferenceUnsupported, "Manual reference lookup is unavailable in Codex.");
      }
      const panel = selector.view === "panel";
      const navigationReference = selector.navigationReference;
      if (navigationReference && (entry !== "work" || !panel || selector.manualReference || selector.panelReadGrant)) {
        throw new PlanError(PlanErrorCode.InvalidPlan, "A navigation reference requires a Work panel lookup.");
      }
      const planId = handle?.planId ?? selector.planId;
      const panelReadGrant = handle?.grant ?? selector.panelReadGrant;
      if (panelReadGrant && (entry !== "work" || !panel || !planId || selector.manualReference)) {
        throw new PlanError(PlanErrorCode.InvalidPlan, "A panel read grant requires an explicit Work panel lookup.");
      }
      const output = navigationReference
        ? store.lookupFromPanelReference(navigationReference.planId, (owner) => owner !== undefined
          && allowsWorkManualReference(owner) && verifyPanelReadGrant(secret, navigationReference.planId, owner, navigationReference.grant),
        planId, selector.knownRevision)
        : panelReadGrant && planId
          ? store.lookup(planId, undefined, selector.knownRevision, false, (owner) =>
            owner !== undefined && allowsWorkManualReference(owner) && verifyPanelReadGrant(secret, planId, owner, panelReadGrant))
          : store.lookup(planId, context, selector.knownRevision, openingPanel || (panel && selector.includePlans),
            panel && selector.manualReference ? allowsWorkManualReference : undefined);
      const { result } = output;
      const revision = result.status === "snapshot" ? result.plan.revision
        : result.status === "unchanged" ? result.revision : undefined;
      const response = success(output, revision === undefined
        ? result.status === "no_active" ? "This conversation has plans but no active plan." : "No plan is associated."
        : `Plan revision ${revision}.`);
      if (openingPanel && entry === "work" && context && result.status === "snapshot") {
        const refreshHandle = randomUUID();
        const grant = issuePanelReadGrant(secret, result.plan.planId, context, "metadata");
        panelHandles.set(refreshHandle, { planId: result.plan.planId, grant });
        if (panelHandles.size > maxPanelHandles) {
          const oldest = panelHandles.keys().next().value;
          if (oldest !== undefined) panelHandles.delete(oldest);
        }
        response._meta = { panelReadGrant: grant };
        response.structuredContent = {
          ...output, refreshHandle, refreshReference: issuePanelReadGrant(secret, result.plan.planId, context, "result"),
        };
      }
      return { response, outcome: result.status, revision };
    }

    server.registerTool("plan_get", {
      title: "Get work plan",
      description: "Read the active plan before working. Use planId to read another plan from this conversation without activating it.",
      inputSchema: getInput, outputSchema: lookupOutput, annotations: readOnly,
      _meta: { ui: { visibility: ["model", "app"] } },
    }, (input, ctx) => {
      const handle = panelHandle(input);
      return run("plan_get", input.navigationReference ? "panel-navigation" : input.panelReadGrant || handle ? "panel-grant"
        : input.view === "panel" && input.manualReference ? "panel-manual" : input.view ?? "unspecified", ctx.mcpReq._meta,
        (context) => read(input, context, false, handle));
    });

    server.registerTool("plan_list", {
      title: "List conversation plans",
      description: "List this conversation's plan summaries, active first. Pass nextCursor unchanged for the next page.",
      inputSchema: listInput, outputSchema: listOutput, annotations: readOnly,
    }, (input, ctx) => run("plan_list", "agent", ctx.mcpReq._meta, (context) => {
      const page = store.list(input, context);
      return { response: success(page, `Returned ${page.plans.length} plans.`), outcome: "read" };
    }));

    server.registerTool("plan_activate", {
      title: "Activate work plan",
      description: "Select an existing plan in this conversation without changing activities or their history. Use the latest expectedSelectionRevision for a switch.",
      inputSchema: activateInput, outputSchema: activateOutput, annotations: write,
    }, (input, ctx) => run("plan_activate", "agent", ctx.mcpReq._meta, (context) => {
      const selection = store.activate(input, context);
      return { response: success(selection, `Selected plan ${selection.planId}.`), outcome: "selected" };
    }, true));

    server.registerTool("plan_history", {
      title: "Read plan history",
      description: "Read the active plan's activity revisions or pass planId for another plan in this conversation. Pass nextCursor unchanged to continue.",
      inputSchema: historyInput, outputSchema: historyOutput, annotations: readOnly,
    }, (input, ctx) => run("plan_history", "agent", ctx.mcpReq._meta, (context) => {
      const page = store.history(input, context);
      return { response: success(page, `Returned ${page.entries.length} plan revisions.`), outcome: "read" };
    }));

    server.registerTool("plan_panel", {
      title: "Work plan panel",
      description: "Open the conversation's work plan panel. Reuse the existing panel when creating or activating another plan in the same conversation. The selector lists the conversation's plans. Reopen on request or when the panel was closed. Pass a known plan reference to show a specific plan when opening the panel.",
      inputSchema: panelInput, outputSchema: panelOutput, annotations: readOnly,
      _meta: { ui: { resourceUri: panelUri, visibility: ["model", "app"] }, "openai/ui": panelMetadata },
    }, (input, ctx) => run("plan_panel", "entrypoint-or-inline", ctx.mcpReq._meta,
      (context) => read(input, context, true)));

    return server;
  };
}
