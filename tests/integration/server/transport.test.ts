/** Tests for listeners, HTTP limits, partial startup, and orderly local shutdown. */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createInput, lookupOutput, planSchema } from "../../../src/domain/contracts.js";
import { defaultWorkPort, maxRequestBodySize, startHttpServer } from "../../../src/server/http.js";

/** Occupies a system-assigned port to verify startup recovery. */
async function occupy(port = 0) {
  const socket = createServer().listen(port, "127.0.0.1");
  await once(socket, "listening");
  const address = socket.address();
  assert.ok(address && typeof address !== "string");
  return { socket, port: address.port };
}

/** Releases the auxiliary listener used to create a bind conflict. */
function release(server: Server) {
  return new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

test("rejects incompatible ports and rolls both listeners back after a bind failure", async () => {
  await assert.rejects(startHttpServer("", { workPort: 19001, codexPort: 19001 }), /distinct ports/);
  await assert.rejects(startHttpServer("", { workPort: 0, codexPort: defaultWorkPort }), /reserved/);
  await assert.rejects(startHttpServer("", { workPort: 0, codexPort: 65536 }), /Invalid Codex port/);
  const work = await occupy();
  const blocked = await occupy();
  await release(work.socket);
  try {
    await assert.rejects(startHttpServer("", { workPort: work.port, codexPort: blocked.port }), /Codex listener.*EADDRINUSE/);
    const rebound = await occupy(work.port);
    await release(rebound.socket);
    await assert.rejects(startHttpServer("", { workPort: blocked.port, codexPort: work.port }), /Work listener.*EADDRINUSE/);
    const codexStillFree = await occupy(work.port);
    await release(codexStillFree.socket);
  } finally {
    await release(blocked.socket);
  }
});

test("restarts the production entry point with both loopback listeners and drains on shutdown", { timeout: 20000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "tracker-transport-"));
  const children = new Map<ChildProcess, Promise<unknown>>();
  t.after(async () => {
    for (const [child, exited] of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    }
    await rm(dir, { recursive: true, force: true });
  });
  const work = await occupy();
  const codex = await occupy();
  await Promise.all([release(work.socket), release(codex.socket)]);

  /** Starts the real entry point in a child process with a temporary database and ports. */
  async function launch() {
    const main = new URL("../../../src/server/main.js", import.meta.url);
    // Signals production shutdown through IPC on Windows, where child.kill exits abruptly.
    const script = `await import(${JSON.stringify(main.href)});
      process.once("message", () => { process.emit("SIGINT"); process.disconnect(); });`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, PLAN_TRACKER_DB_PATH: join(dir, "plans.sqlite"), PLAN_TRACKER_PORT: String(work.port),
        PLAN_TRACKER_CODEX_PORT: String(codex.port), PLAN_TRACKER_CODEX_PILOT: "1", PLAN_TRACKER_DIAGNOSTICS: "0" },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    const exited = once(child, "exit");
    children.set(child, exited);
    assert.ok(child.stdout && child.stderr);
    let errors = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { errors += chunk; });
    const lines = createInterface({ input: child.stdout });
    const started = (async () => {
      const urls: string[] = [];
      for await (const line of lines) {
        const url = line.match(/http:\/\/\S+$/)?.[0];
        if (url) urls.push(url);
        if (urls.length === 2) return urls;
      }
      throw new Error(errors || "Server stopped before both listeners started.");
    })();
    const urls = await started;
    assert.deepEqual(urls, [`http://127.0.0.1:${work.port}/mcp`, `http://127.0.0.1:${codex.port}/codex/mcp`]);
    return {
      urls,
      async close() {
        child.send("shutdown");
        assert.deepEqual(await exited, [0, null], errors);
      },
    };
  }

  /** Connects clients to both endpoints and ensures they close even if the case fails. */
  async function useClients(urls: string[], work: (clients: Client[]) => Promise<void>) {
    const clients = urls.map(() => new Client({ name: "process-transport-test", version: "1.0.0" }));
    try {
      await Promise.all(clients.map((client, i) => client.connect(new StreamableHTTPClientTransport(new URL(urls[i])))));
      await work(clients);
    } finally {
      await Promise.all(clients.map((client) => client.close()));
    }
  }

  const metas = [{ "openai/session": "synthetic-identity" }, { threadId: "synthetic-identity" }];
  const first = await launch();
  const snapshots: unknown[] = [];
  await useClients(first.urls, async (clients) => {
    assert.equal((await fetch(new URL("/codex/mcp", first.urls[0]))).status, 404);
    assert.equal((await fetch(new URL("/mcp", first.urls[1]))).status, 404);
    await Promise.all(clients.map(async (client, i) => {
      assert.equal((await client.listTools()).tools.length, 7);
      const result = await client.callTool({ name: "plan_create", _meta: metas[i], arguments: {
        title: `Synthetic fixture ${i}`, objective: "Verify transport recovery", description: "Verify a synthetic plan survives shutdown.",
        activities: [{ title: "Verify snapshot", description: "Inspect the synthetic plan." }], operationId: `transport-create-${i}`,
      } });
      assert.equal(result.isError, undefined);
      snapshots[i] = result.structuredContent;
    }));
    assert.notDeepEqual(snapshots[0], snapshots[1]);
  });
  const incomplete = connect(work.port, "127.0.0.1");
  const disconnected = new Promise<void>((resolve, reject) => {
    incomplete.once("close", () => resolve());
    incomplete.once("error", (error: NodeJS.ErrnoException) => {
      // Closing an incomplete request at the shutdown deadline can reset the socket on Windows.
      if (error.code !== "ECONNRESET") reject(error);
    });
  });
  await once(incomplete, "connect");
  incomplete.write("POST /mcp HTTP/1.1\r\nHost: localhost\r\nContent-Length: 100\r\n\r\n{");
  await Promise.all([first.close(), disconnected]);

  const second = await launch();
  await useClients(second.urls, async (clients) => {
    await Promise.all(clients.map(async (client, i) => {
      const active = await client.callTool({ name: "plan_get", arguments: {}, _meta: metas[i] });
      const snapshot = active.structuredContent as { result: { plan: unknown } };
      assert.deepEqual({ plan: snapshot.result.plan }, snapshots[i]);
    }));
  });
  await second.close();
});

test("accepts the largest plan and enforces the MCP body budget", { timeout: 20000 }, async (t) => {
  const server = await startHttpServer("", { workPort: 0, codexPort: 0 });
  t.after(() => server.close());
  const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  const encode = (name: string, args: object, meta: object) =>
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: meta } });
  const post = (body: string, url = server.workUrl) => fetch(url, { method: "POST", headers, body });

  /** Extracts the JSON-RPC object from a test HTTP response. */
  async function rpcBody(response: Response) {
    const text = await response.text();
    const data = response.headers.get("content-type")?.includes("text/event-stream")
      ? text.split("\n").find((line) => line.startsWith("data: "))?.slice(6)
      : text;
    assert.ok(data);
    return JSON.parse(data) as { error?: unknown; result?: { isError?: boolean; structuredContent?: unknown } };
  }
  const planResult = async (response: Response) =>
    planSchema.parse(((await rpcBody(response)).result?.structuredContent as { plan?: unknown })?.plan);
  const lookupResult = async (response: Response) => lookupOutput.parse((await rpcBody(response)).result?.structuredContent).result;

  const details = {
    title: "Synthetic activity",
    description: "Describe the objective and scope of this synthetic activity. ".repeat(4).trim(),
  };
  const hierarchy = (activity: typeof details) => Array.from({ length: 20 }, () => ({
    ...activity, subactivities: Array.from({ length: 20 }, () => activity),
  }));
  const representative = {
    title: "Synthetic plan", description: "Validate a synthetic batch", objective: "Verify synthetic data",
    operationId: "diagnostic-valid-plan", activities: hierarchy(details),
  };
  const representativeBody = encode("plan_create", representative, { "openai/session": "diagnostic" });
  assert.equal(Buffer.byteLength(representativeBody), 122_869);
  const representativeResponse = await post(representativeBody);
  assert.equal(representativeResponse.status, 200);
  assert.equal((await planResult(representativeResponse)).activities.length, 420);

  const escapeUnicode = (json: string) => json.replaceAll("中", "\\u4e2d");
  const maximum = {
    title: "中".repeat(120), description: "中".repeat(240), objective: "中".repeat(360),
    operationId: "中".repeat(80), expectedSelectionRevision: Number.MAX_SAFE_INTEGER, replaceUnfinished: true,
    activities: hierarchy({ title: "中".repeat(120), description: "中".repeat(1000) }),
  };
  assert.ok(createInput.safeParse(maximum).success);
  assert.equal(Buffer.byteLength(escapeUnicode(JSON.stringify(maximum))), 2_840_306);
  const maximumBody = escapeUnicode(encode("plan_create", { ...maximum, expectedSelectionRevision: 0 },
    { threadId: "中".repeat(1024) }));
  assert.ok(Buffer.byteLength(maximumBody) < maxRequestBodySize);
  const maximumResponse = await post(maximumBody, server.codexUrl);
  assert.equal(maximumResponse.status, 200);
  const snapshot = await planResult(maximumResponse);
  assert.equal(snapshot.activities.length, 420);
  assert.equal(snapshot.activities.at(-1)?.description, "中".repeat(1000));

  const read = encode("plan_get", {}, { "openai/session": "diagnostic" });
  const atLimit = read.padEnd(maxRequestBodySize, " ");
  const accepted = await post(atLimit);
  assert.equal(accepted.status, 200);
  assert.equal((await lookupResult(accepted)).status, "snapshot");

  const malformed = await post("{");
  assert.equal(malformed.status, 400);
  await malformed.text();
  const invalid = await post(encode("plan_create", { ...representative, title: "" }, { "openai/session": "diagnostic" }));
  const invalidResult = await rpcBody(invalid);
  assert.ok(invalidResult.error || invalidResult.result?.isError);
  const active = await post(read);
  const current = await lookupResult(active);
  assert.equal(current.status, "snapshot");
  assert.equal(current.plan.revision, 1);
});
test("closes oversized uploads without waiting for the remaining body and releases aborted uploads", { timeout: 10000 }, async (t) => {
  const diagnostics: string[] = [];
  const server = await startHttpServer("", { workPort: 0, log: (line) => diagnostics.push(line) });
  t.after(() => server.close());

  /** Sends a chunked upload and captures the transport HTTP closure. */
  async function upload(write: (socket: ReturnType<typeof connect>) => void) {
    const socket = connect(Number(server.workUrl.port), "127.0.0.1");
    socket.setTimeout(2500, () => socket.destroy(new Error("Server did not close the upload")));
    const closed = once(socket, "close");
    let response = "";
    socket.setEncoding("utf8").on("data", (chunk: string) => { response += chunk; });
    try {
      await once(socket, "connect");
      write(socket);
      await closed;
      return response;
    } finally {
      socket.destroy();
    }
  }

  const headers = "POST /mcp HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\n";
  const oversized = maxRequestBodySize + 1;
  const length = await upload((socket) => {
    socket.write(headers + `Content-Length: ${oversized}\r\n\r\n`);
  });
  const chunked = await upload((socket) => {
    socket.write(headers + "Transfer-Encoding: chunked\r\n\r\n");
    socket.write(`${oversized.toString(16)}\r\n`);
    socket.write(Buffer.alloc(oversized, 32));
    // Leaves the request incomplete to verify that the handler stops reading at the limit.
  });
  for (const response of [length, chunked]) {
    assert.match(response, /^HTTP\/1\.1 413 /);
    assert.match(response, /^connection: close\r$/im);
  }
  assert.deepEqual(diagnostics, []);

  const aborted = await upload((socket) => {
    socket.end(headers + "Content-Length: 100\r\n\r\n{");
  });
  assert.match(aborted, /^HTTP\/1\.1 400 /);
  assert.equal(diagnostics.length, 1);
  assert.equal(JSON.parse(diagnostics[0]).outcome, "transport_error");

  const response = await fetch(server.workUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /"name":"plan_create"/);
});
