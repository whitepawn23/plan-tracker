/**
 * Owns loopback listeners, MCP adapters, SQLite, and process cancellation.
 * Partial startup always uses the same orderly shutdown path.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { localhostHostValidation, localhostOriginValidation, toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { PlanStore } from "../domain/plan-store.js";
import { SqlitePlanPersistence } from "../storage/sqlite.js";
import type { McpEntry } from "./context.js";
import { createProbe } from "./mcp.js";
import { hasOpenAiMcpClientIdentity, type OpenAiMcpClientIssuer } from "./work-client-certificate.js";
import { createWriteRetry } from "./write-retry.js";

/**
 * Operational transport limit: covers maximum creation input (2,840,306 bytes)
 * plus 16 KiB of MCP framing and metadata, rounded up to the next KiB.
 */
export const maxRequestBodySize = 2_790 * 1024;

/** Local IPv4 address required by both listeners. */
const loopbackAddress = "127.0.0.1";
/** Distinct MCP paths that separate the Work and Codex endpoints. */
const workMcpPath = "/mcp";
const codexMcpPath = "/codex/mcp";
/** Allowed range for configurable TCP ports, including 0 for tests. */
const minimumPort = 0;
const maximumPort = 65_535;
/** Operational timeout before ending incomplete HTTP connections during shutdown. */
const shutdownGraceMs = 2_000;
/** Default operational port for the Work endpoint. */
export const defaultWorkPort = 8787;
/** Default operational port for the Codex pilot endpoint. */
export const defaultCodexPort = 18787;

/** Reduces unknown startup errors to safe text without replacing their cause. */
function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : "Unknown listener error.";
}

/** Injectable transport configuration; port 0 enables ephemeral-port tests. */
interface HttpOptions {
  /** SQLite file; `:memory:` provides disposable storage by default. */
  dbPath?: string;
  /** Work port; accepts zero for system-assigned test ports. */
  workPort?: number;
  /** Enables Codex when set; zero allows isolated tests. */
  codexPort?: number;
  /** Requires the mTLS identity supplied by Nginx for Work only. */
  workClientCertificateProxy?: boolean;
  /** OpenAI intermediate CA validated at startup when proxy mode is enabled. */
  workClientCertificateIssuer?: OpenAiMcpClientIssuer;
  /** Optional receiver for sanitized diagnostics. */
  log?: (line: string) => void;
}

/**
 * Validates ports, prepares resources, and binds authorized endpoints.
 * @param panelHtml Static panel resource served by the MCP tool.
 * @param options Optional paths, ports, and diagnostics receiver.
 * @returns Effective addresses and idempotent closure of the resource set.
 * @throws If startup or cleanup fails; a cleanup failure is added to the initial cause.
 */
export async function startHttpServer(panelHtml: string, {
  dbPath = ":memory:", workPort = defaultWorkPort, codexPort, workClientCertificateProxy = false,
  workClientCertificateIssuer, log,
}: HttpOptions = {}) {
  // Zero is available so tests can receive system-assigned ports.
  for (const [entry, port] of [["Work", workPort], ["Codex", codexPort]] as const) {
    if (port !== undefined && (!Number.isInteger(port) || port < minimumPort || port > maximumPort)) {
      throw new Error(`Invalid ${entry} port: ${port}.`);
    }
  }
  if (codexPort === defaultWorkPort) {
    throw new Error(`Port ${defaultWorkPort} is reserved for the Work tunnel.`);
  }
  if (codexPort !== undefined && codexPort !== 0 && codexPort === workPort) {
    throw new Error("Work and Codex require distinct ports.");
  }
  if (workClientCertificateProxy && !workClientCertificateIssuer) {
    throw new Error("Work proxy mTLS requires a validated OpenAI intermediate CA.");
  }

  let ready = false;
  const persistence = new SqlitePlanPersistence(dbPath, (failure) => {
    if (!ready) return;
    ready = false;
    // A failed handler must report its error before MCP streams are closed.
    setImmediate(() => {
      void close().catch((error: unknown) => console.error(error));
      log?.(JSON.stringify({
        at: new Date().toISOString(),
        outcome: "storage_rollback_failed",
        causes: failure.errors.map((error: unknown) =>
          error instanceof Error && "errcode" in error && typeof error.errcode === "number"
            ? error.errcode : null),
      }));
    });
  });
  const store = new PlanStore(persistence);
  const validateHost = localhostHostValidation();
  const validateOrigin = localhostOriginValidation();
  const shutdown = new AbortController();
  const requestSignal = new AsyncLocalStorage<AbortSignal>();
  const retryWrite = createWriteRetry(shutdown.signal, () => requestSignal.getStore());

  /** Builds a listener and MCP handler; the server owns both until shutdown. */
  function listener(entry: McpEntry, path: string) {
    const handler = createMcpHandler(createProbe(panelHtml, store, persistence.contextKey, retryWrite, log, entry));
    const handleRequest = toNodeHandler(handler, {
      maxRequestBodySize,
      onerror: () => log?.(JSON.stringify({ at: new Date().toISOString(), outcome: "transport_error", entry })),
    });
    const server = createServer((req, res) => {
      if (!validateHost(req, res) || !validateOrigin(req, res)) return;
      if (req.url !== path || (entry === "codex"
        && (req.socket.localAddress !== loopbackAddress || req.socket.remoteAddress !== loopbackAddress))) {
        res.writeHead(404).end();
      } else if (entry === "work" && workClientCertificateProxy
        && !hasOpenAiMcpClientIdentity({
          verification: req.headers["x-openai-client-verify"],
          certificate: req.headers["x-openai-client-cert"],
        }, workClientCertificateIssuer)) {
        res.writeHead(403, { Connection: "close" }).end();
      } else if (!ready) {
        res.writeHead(503, { Connection: "close" }).end();
      } else {
        const cancellation = new AbortController();
        res.once("close", () => cancellation.abort());
        void requestSignal.run(cancellation.signal, () => handleRequest(req, res));
      }
    });
    return { server, handler };
  }

  const work = listener("work", workMcpPath);
  const codex = codexPort === undefined ? undefined : listener("codex", codexMcpPath);
  const listeners = codex ? [work, codex] : [work];
  let closing: Promise<void> | undefined;
  /** Starts one shutdown sequence and cancels pending operations first. */
  function close() {
    ready = false;
    shutdown.abort();
    return closing ??= (async () => {
      const sockets = listeners.filter(({ server }) => server.listening).map(({ server }) =>
        new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
      // Closing handlers ends SDK streams; the deadline bounds incomplete HTTP requests.
      const deadline = setTimeout(() => {
        for (const { server } of listeners) server.closeAllConnections();
      }, shutdownGraceMs);
      try {
        const results = await Promise.allSettled([...sockets, ...listeners.map(({ handler }) => handler.close())]);
        const failures = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
        if (failures.length) throw new AggregateError(failures, "Failed to close MCP transport.");
      } finally {
        clearTimeout(deadline);
        persistence.close();
      }
    })();
  }

  /** Binds a listener and returns its system-assigned port. */
  async function bind(server: Server, port: number, name: string) {
    try {
      server.listen(port, loopbackAddress);
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing HTTP address.");
      return address.port;
    } catch (cause) {
      throw new Error(`Could not open ${name} listener at ${loopbackAddress}:${port}: ${errorMessage(cause)}`, { cause });
    }
  }

  try {
    const workBoundPort = await bind(work.server, workPort, "Work");
    const codexBoundPort = codex && await bind(codex.server, codexPort!, "Codex");
    ready = true;
    return {
      workUrl: new URL(`http://${loopbackAddress}:${workBoundPort}${workMcpPath}`),
      codexUrl: codexBoundPort === undefined ? undefined : new URL(`http://${loopbackAddress}:${codexBoundPort}${codexMcpPath}`),
      close,
    };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "MCP startup and cleanup failed.");
    }
    throw error;
  }
}
