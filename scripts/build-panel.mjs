/**
 * Builds the public `dist/panel.html` artifact from the repository's React and CSS sources.
 * Requires the current Node build and writes only under `dist`.
 */
import { build } from "esbuild";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
if (typeof version !== "string" || !version) throw new Error("Missing panel version in package.json");
const outputPath = resolve(process.argv[2] ?? "dist/panel.html");

const bundle = await build({
  entryPoints: ["src/ui/panel.tsx"],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "es2022",
  jsx: "automatic",
  minify: true,
  define: { "process.env.NODE_ENV": '"production"', PANEL_VERSION: JSON.stringify(version) },
  write: false,
});
const [cssSource, channelSvg] = await Promise.all([
  readFile("src/ui/panel.css", "utf8"),
  readFile("design/channel.svg", "utf8"),
]);
const css = cssSource.replaceAll("__PLAN_TRACKER_CHANNEL_ICON__", `data:image/svg+xml,${encodeURIComponent(channelSvg)}`);
if (css === cssSource) throw new Error("The panel CSS is missing its Channel icon slot.");
const script = bundle.outputFiles[0].text.replaceAll(/<\/script/gi, "<\\/script");
await writeFile(outputPath, `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Plan Tracker</title><style>${css}</style></head>
<body><div id="root"></div><script>${script}</script></body></html>`);
