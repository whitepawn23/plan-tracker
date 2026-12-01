/**
 * Stages the private plugin package from repository assets in a new destination
 * and optionally checks its identity against the manifest and app association
 * files of an existing local package.
 */
import { cp, lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const [registeredId, destination = "dist/private-plugin", privateBaseline, pluginName] = process.argv.slice(2);
if (!/^plugin_asdk_app_[a-zA-Z0-9]+$/.test(registeredId ?? "")) {
  throw new Error("Pass the plugin_asdk_app_… ID from the existing ChatGPT plugin URL.");
}
if (pluginName && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(pluginName)) {
  throw new Error("Plugin name must be a lowercase kebab-case identifier.");
}

const source = fileURLToPath(new URL("../plugin/", import.meta.url));
/** Rejects existing destinations without changing files, directories, or links. */
try {
  await lstat(destination);
  throw new Error(`Staging destination already exists: ${destination}`);
} catch (error) {
  if (error instanceof Error && "code" in error && error.code === "ENOENT") {
    // The requested destination is new; the parent may still need creation.
  } else {
    throw error;
  }
}
await mkdir(dirname(destination), { recursive: true });
await mkdir(destination);
if (privateBaseline) {
  const manifestPath = ".codex-plugin/plugin.json";
  const associationPath = join(privateBaseline, ".app.json");
  const published = JSON.parse(await readFile(join(privateBaseline, manifestPath), "utf8"));
  const association = JSON.parse(await readFile(associationPath, "utf8"));
  const candidate = JSON.parse(await readFile(join(source, "plugin.json"), "utf8"));
  const candidateInterface = candidate.extensions?.["com.openai"]?.interface;
  const registeredAppId = registeredId.slice("plugin_".length);
  const baselineApps = association.apps ?? {};
  const matchingBaselineName = Object.entries(baselineApps)
    .find(([, app]) => app?.id === registeredAppId)?.[0];
  if (published.apps !== "./.app.json" || Object.keys(baselineApps).length === 0) {
    throw new Error("The baseline does not contain a registered MCP app mapping.");
  }
  if (!matchingBaselineName && !pluginName) {
    throw new Error("A new plugin name is required when rebinding a different MCP app.");
  }
  if (!/^\d+\.\d+\.\d+$/.test(candidate.version) || !candidateInterface) {
    throw new Error("Expected a plugin release version and OpenAI interface metadata.");
  }
  const finalName = pluginName ?? published.name;
  const finalAssociation = matchingBaselineName
    ? association
    : { apps: { [finalName]: { id: registeredAppId } } };
  await mkdir(join(destination, ".codex-plugin"));
  const brandedManifest = {
    ...published,
    name: finalName,
    version: candidate.version,
    description: candidate.description ?? published.description,
    interface: { ...published.interface, ...candidateInterface },
  };
  await writeFile(join(destination, manifestPath), JSON.stringify(brandedManifest, null, 2) + "\n");
  await writeFile(join(destination, ".app.json"), JSON.stringify(finalAssociation, null, 2) + "\n");
} else {
  await cp(join(source, "plugin.json"), join(destination, "plugin.json"));
  const apps = { apps: { [pluginName ?? "agent-plan-tracker"]: { id: registeredId.slice("plugin_".length) } } };
  await writeFile(join(destination, ".app.json"), JSON.stringify(apps, null, 2) + "\n");
}
await cp(join(source, "skills"), join(destination, "skills"), { recursive: true });
await cp(join(source, "assets"), join(destination, "assets"), { recursive: true });
for (const name of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) {
  await cp(join(source, "..", name), join(destination, name));
}
