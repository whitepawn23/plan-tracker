/**
 * Runs visible bundle interactions in Chromium with an MCP
 * simulation. Uses a temporary profile; `--benchmark` selects the measurement host.
 */
import { spawn } from "node:child_process";
import { readFile, mkdtemp, mkdir, realpath, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { basename, dirname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const browserPath = process.argv[2] ?? process.env.CHROMIUM_PATH;
if (!browserPath) throw new Error("Pass the path to a Chromium browser or set CHROMIUM_PATH.");
const benchmark = process.argv.includes("--benchmark");
const captureIndex = process.argv.indexOf("--capture");
const captureMode = captureIndex < 0 ? undefined : process.argv[captureIndex + 1];
if (captureMode && !["main", "settings"].includes(captureMode)) {
  throw new Error("Capture mode must be `main` or `settings`.");
}
const themeIndex = process.argv.indexOf("--theme");
const captureTheme = themeIndex < 0 ? "dark" : process.argv[themeIndex + 1];
if (captureMode && !["light", "dark"].includes(captureTheme)) {
  throw new Error("Capture theme must be `light` or `dark`.");
}
if (!captureMode && themeIndex >= 0) throw new Error("`--theme` requires `--capture`.");
const outputIndex = process.argv.indexOf("--out");
const outputPath = outputIndex >= 0 ? process.argv[outputIndex + 1] : undefined;
const capturePath = captureMode
  ? resolve(outputPath ?? `docs/screenshots/panel-${captureMode}${captureMode === "settings" && captureTheme === "light" ? "-light" : ""}.png`)
  : undefined;
if (captureMode && outputIndex >= 0 && !outputPath) {
  throw new Error("Pass a file path after `--out`.");
}

const files = {
  "/": await readFile(new URL(benchmark ? "../../scripts/benchmarks/benchmark-panel.html" : "panel-host.html", import.meta.url)),
  "/panel": await readFile(new URL("../../dist/panel.html", import.meta.url)),
  "/package.json": await readFile(new URL("../../package.json", import.meta.url)),
};
files["/panel-hosted"] = files["/panel"].toString().replace("<script>",
  "<script>window.openai = parent.createWidgetBridge();</script><script>");
const diagnostics = [];
const browserOutput = [];
/** Retains a bounded diagnostic window for browser failures. */
const record = (entries, message) => {
  entries.push(message);
  if (entries.length > 20) entries.shift();
};
const instrumentation = `<script>
  /** Forwards bundle errors to the test process over local HTTP. */
  function report(kind, message) {
    fetch("/diagnostic", { method: "POST", body: kind + "\\n" + message, keepalive: true }).catch(() => {});
  }
  addEventListener("error", (event) => report("UNCAUGHT_PANEL_ERROR", event.error?.stack ?? event.message));
  addEventListener("unhandledrejection", (event) => {
    if (typeof parent.isExpectedPanelUnhandledRejection === "function" && parent.isExpectedPanelUnhandledRejection()) return;
    report("UNHANDLED_PANEL_REJECTION", event.reason?.stack ?? String(event.reason));
  });
</script>`;
for (const path of ["/", "/panel", "/panel-hosted"]) {
  files[path] = files[path].toString().replace(/<meta charset="utf-8">/i, "$&" + instrumentation);
}
files["/panel-probed"] = files["/panel"].replace("<body>",
  '<body><script>parent.probePanel(window);</script>');
if (!benchmark) {
  const { version } = JSON.parse(files["/package.json"].toString());
  const panelSourcePath = fileURLToPath(new URL("../../src/ui/panel.tsx", import.meta.url));
  // Injects an SDK error after a real RPC response; wire-level JSON-RPC errors use numeric codes.
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import { App } from "@modelcontextprotocol/ext-apps";
        import "./src/ui/panel.tsx";
        const callServerTool = App.prototype.callServerTool;
        const close = App.prototype.close;
        /** Injects transport close failures to check containment. */
        App.prototype.close = async function (...args) {
          parent.recordPanelCloseAttempt();
          const mode = parent.takePanelCloseFailureMode();
          if (mode === "before-cleanup") throw new Error("Injected close failure before SDK cleanup");
          const result = await close.apply(this, args);
          if (mode === "after-cleanup") throw new Error("Injected close failure after SDK cleanup");
          return result;
        };
        /** Injects the requested SDK error after a tool response. */
        App.prototype.callServerTool = async function (...args) {
          const result = await callServerTool.apply(this, args);
          if (parent.failPanelRead()) throw Object.assign(new Error("Injected bridge loss"), { code: "CONNECTION_CLOSED" });
          return result;
        };
      `,
      resolveDir: fileURLToPath(new URL("../..", import.meta.url)),
    },
    plugins: [{
      name: "panel-test-unmount",
      setup(build) {
        build.onLoad({ filter: /panel\.tsx$/ }, async ({ path }) => {
          if (normalize(path) !== normalize(panelSourcePath)) return;
          const contents = await readFile(path, "utf8");
          const mount = 'createRoot(document.getElementById("root")!).render(<Panel />);';
          if (!contents.includes(mount)) throw new Error("Panel test mount point changed; update the test-only unmount probe.");
          return {
            contents: contents.replace(mount,
              'const panelRoot = createRoot(document.getElementById("root")!); parent.unmountPanelForTest = () => panelRoot.unmount(); panelRoot.render(<Panel />);'),
            loader: "tsx",
          };
        });
      },
    }],
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    jsx: "automatic",
    minify: true,
    define: { "process.env.NODE_ENV": '"production"', PANEL_VERSION: JSON.stringify(version) },
    write: false,
  });
  const script = outputFiles[0].text.replaceAll(/<\/script/gi, "<\\/script");
  files["/panel-reconnecting"] = files["/panel-probed"].replace(
    /(<div id="root"><\/div><script>)[\s\S]*?(<\/script>)/,
    (_, opening, closing) => opening + script + closing,
  );
}
const temp = await realpath(tmpdir());
const profile = await mkdtemp(join(temp, "plan-tracker-browser-"));
const server = createServer();
let browser;
let exited;
let timeout;

try {
  const result = new Promise((resolve, reject) => {
    timeout = setTimeout(() => reject(new Error("The simulated host did not finish within 75 seconds.")), 75000);
    server.on("request", async (request, response) => {
      record(diagnostics, `${request.method} ${request.url}`);
      if (request.method === "POST" && ["/result", "/diagnostic"].includes(request.url)) {
        let body = "";
        try {
          for await (const chunk of request) body += chunk;
          response.end();
          if (request.url === "/diagnostic") {
            record(diagnostics, body);
            if (body.startsWith("UNCAUGHT_PANEL_ERROR\n") || body.startsWith("UNHANDLED_PANEL_REJECTION\n")) {
              reject(new Error(body));
            }
            return;
          }
          const result = JSON.parse(body);
          if (result.error) reject(new Error(result.error));
          else resolve(result.checks);
        } catch (error) {
          response.end();
          reject(error);
        }
      } else if (Object.hasOwn(files, new URL(request.url, "http://localhost").pathname)) {
        const path = new URL(request.url, "http://localhost").pathname;
        response.setHeader("Content-Type", path === "/package.json"
          ? "application/json" : "text/html; charset=utf-8");
        response.end(files[path]);
      } else {
        response.writeHead(404).end();
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  if (capturePath) await mkdir(dirname(capturePath), { recursive: true });
  browser = spawn(browserPath, [
    "--headless", "--disable-background-timer-throttling", "--no-first-run",
    "--no-default-browser-check", "--enable-logging=stderr", `--user-data-dir=${profile}`,
    ...(capturePath ? [`--window-size=500,800`, `--virtual-time-budget=2000`, `--screenshot=${capturePath}`] : []),
    `http://127.0.0.1:${server.address().port}/${captureMode ? `?capture=${captureMode}&theme=${captureTheme}` : ""}`,
  ], { stdio: ["ignore", "pipe", "pipe"] });
  for (const stream of [browser.stdout, browser.stderr]) {
    stream.setEncoding("utf8").on("data", (chunk) => record(browserOutput, chunk.trim()));
  }
  exited = once(browser, "exit");
  if (capturePath) {
    const [code] = await exited;
    if (code !== 0) throw new Error(`Chromium exited with status ${code} during screenshot capture.`);
    const image = await stat(capturePath);
    if (image.size === 0) throw new Error("Chromium produced an empty screenshot.");
    console.log(`Screenshot saved to ${capturePath} (${image.size} bytes)`);
  } else {
    const checks = await Promise.race([
      result,
      exited.then(([code]) => { throw new Error(`Chromium exited before reporting results (${code}).`); }),
    ]);
    for (const check of checks) console.log(`✔ ${check}`);
  }
} catch (error) {
  console.error(["Host requests and JavaScript errors", ...diagnostics,
    "Chromium output", ...browserOutput].join("\n"));
  throw error;
} finally {
  clearTimeout(timeout);
  if (browser && browser.exitCode === null && browser.signalCode === null) {
    browser.kill();
    await exited.catch(() => {});
  }
  server.close();
  server.closeAllConnections();
  const resolvedProfile = await realpath(profile);
  if (dirname(resolvedProfile) === temp && basename(resolvedProfile).startsWith("plan-tracker-browser-")) {
    await rm(resolvedProfile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
