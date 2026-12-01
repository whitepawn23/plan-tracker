/** Runtime entry point: reads configuration, prepares files, and registers signals. */
import { mkdir, readFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultCodexPort, defaultWorkPort, startHttpServer } from "./http.js";
import { loadOpenAiMcpClientIssuer } from "./work-client-certificate.js";

/** Operational range for process-configured ports (excludes ephemeral ports). */
const minimumConfiguredPort = 1;
const maximumConfiguredPort = 65_535;
/** Values accepted by server operational flags. */
const disabledValue = "0";
const enabledValue = "1";

/** Converts a port environment variable to a valid TCP integer. */
function configuredPort(variable: string, fallback: number) {
  const port = Number(process.env[variable] ?? fallback);
  if (!Number.isInteger(port) || port < minimumConfiguredPort || port > maximumConfiguredPort) {
    throw new Error(`${variable} must be an integer between 1 and 65535.`);
  }
  return port;
}

const workPort = configuredPort("PLAN_TRACKER_PORT", defaultWorkPort);
const codexEnabled = process.env.PLAN_TRACKER_CODEX_PILOT ?? disabledValue;
if (codexEnabled !== disabledValue && codexEnabled !== enabledValue) {
  throw new Error("PLAN_TRACKER_CODEX_PILOT must be 0 or 1.");
}
const codexPort = codexEnabled === enabledValue ? configuredPort("PLAN_TRACKER_CODEX_PORT", defaultCodexPort) : undefined;
const workMtlsProxy = process.env.PLAN_TRACKER_WORK_MTLS_PROXY ?? disabledValue;
if (workMtlsProxy !== disabledValue && workMtlsProxy !== enabledValue) {
  throw new Error("PLAN_TRACKER_WORK_MTLS_PROXY must be 0 or 1.");
}
const intermediateCaPath = process.env.PLAN_TRACKER_OPENAI_MTLS_INTERMEDIATE_CA_PATH;
if (workMtlsProxy === enabledValue && (!intermediateCaPath || !isAbsolute(intermediateCaPath))) {
  throw new Error("PLAN_TRACKER_OPENAI_MTLS_INTERMEDIATE_CA_PATH must be an absolute path when proxy mTLS is enabled.");
}
const workClientCertificateIssuer = workMtlsProxy === enabledValue
  ? await loadOpenAiMcpClientIssuer(intermediateCaPath ?? "")
  : undefined;

const html = await readFile(new URL("../../panel.html", import.meta.url), "utf8");
const log = process.env.PLAN_TRACKER_DIAGNOSTICS === enabledValue ? console.log : undefined;
const dbPath = resolve(process.env.PLAN_TRACKER_DB_PATH ?? fileURLToPath(new URL("../../../data/plans.sqlite", import.meta.url)));
await mkdir(dirname(dbPath), { recursive: true });
const server = await startHttpServer(html, {
  dbPath, workPort, codexPort, workClientCertificateProxy: workMtlsProxy === enabledValue,
  workClientCertificateIssuer, log,
});

/** Requests one shutdown path and reports failures through the exit code. */
function shutdown() {
  void server.close().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
console.log(`Agent Plan Tracker · ${server.workUrl}`);
if (server.codexUrl) console.log(`Agent Plan Tracker (Codex) · ${server.codexUrl}`);
