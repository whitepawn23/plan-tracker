/**
 * Posee los listeners loopback, adaptadores MCP, SQLite y cancelación del
 * proceso. El arranque parcial siempre pasa por el mismo cierre ordenado.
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
 * Límite operativo de transporte: cubre la creación máxima (2.840.306 bytes)
 * más 16 KiB de envoltura MCP y metadatos, redondeados al siguiente KiB.
 */
export const maxRequestBodySize = 2_790 * 1024;

/** Dirección IPv4 local exigida por ambos listeners. */
const loopbackAddress = "127.0.0.1";
/** Rutas MCP distintas que separan las entradas Work y Codex. */
const workMcpPath = "/mcp";
const codexMcpPath = "/codex/mcp";
/** Rango permitido para puertos TCP configurables, incluyendo 0 para pruebas. */
const minimumPort = 0;
const maximumPort = 65_535;
/** Tiempo operativo antes de terminar conexiones HTTP incompletas durante cierre. */
const shutdownGraceMs = 2_000;
/** Puerto operativo predeterminado para la entrada Work. */
export const defaultWorkPort = 8787;
/** Puerto operativo predeterminado para la entrada piloto Codex. */
export const defaultCodexPort = 18787;

/** Reduce errores de arranque desconocidos a texto seguro sin reemplazar su causa. */
function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : "Unknown listener error.";
}

/** Configuración inyectable del transporte; puerto 0 permite pruebas efímeras. */
interface HttpOptions {
  /** Archivo SQLite; `:memory:` mantiene almacenamiento desechable por defecto. */
  dbPath?: string;
  /** Puerto de Work; acepta cero para pruebas con asignación del sistema. */
  workPort?: number;
  /** Habilita Codex cuando se define; cero permite pruebas aisladas. */
  codexPort?: number;
  /** Exige identidad mTLS entregada por Nginx exclusivamente en Work. */
  workClientCertificateProxy?: boolean;
  /** CA intermedia OpenAI validada al arrancar cuando el modo proxy está activo. */
  workClientCertificateIssuer?: OpenAiMcpClientIssuer;
  /** Receptor opcional de diagnósticos sanitizados. */
  log?: (line: string) => void;
}

/**
 * Valida puertos, prepara recursos y enlaza las entradas autorizadas.
 * @param panelHtml Recurso estático del panel servido por la herramienta MCP.
 * @param options Rutas, puertos y receptor de diagnósticos opcionales.
 * @returns Direcciones efectivas y cierre idempotente del conjunto de recursos.
 * @throws Si falla el arranque o la limpieza; un fallo de limpieza se agrega a la causa inicial.
 */
export async function startHttpServer(panelHtml: string, {
  dbPath = ":memory:", workPort = defaultWorkPort, codexPort, workClientCertificateProxy = false,
  workClientCertificateIssuer, log,
}: HttpOptions = {}) {
  // El cero queda disponible para que las pruebas reciban puertos asignados por el sistema.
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
    // El handler fallido debe informar su error antes de cerrar los streams MCP.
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

  /** Construye un listener y un handler MCP; el servidor conserva ambos hasta cerrar. */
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
  /** Inicia una sola secuencia de cierre y cancela primero las operaciones pendientes. */
  function close() {
    ready = false;
    shutdown.abort();
    return closing ??= (async () => {
      const sockets = listeners.filter(({ server }) => server.listening).map(({ server }) =>
        new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
      // Cerrar handlers termina streams del SDK; el plazo acota solicitudes HTTP incompletas.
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

  /** Enlaza un listener y devuelve el puerto asignado por el sistema. */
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
