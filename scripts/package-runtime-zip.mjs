/**
 * Generates a deterministic runtime ZIP limited to the public files needed to
 * start the service. Requires a prior build and adds no dependencies; output
 * must remain under `dist/`.
 */
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const outputDirectory = join(repositoryRoot, "dist");
const packageManifest = JSON.parse(await readFile(join(repositoryRoot, "package.json"), "utf8"));
const lockManifest = JSON.parse(await readFile(join(repositoryRoot, "package-lock.json"), "utf8"));
if (packageManifest.version !== lockManifest.version || packageManifest.version !== lockManifest.packages?.[""]?.version) {
  throw new Error("package.json and package-lock.json must declare the same runtime version.");
}
const outputPath = process.argv[2]
  ? resolve(process.cwd(), process.argv[2])
  : join(outputDirectory, `agent-plan-tracker-${packageManifest.version}-runtime.zip`);
const outputRelativePath = relative(outputDirectory, outputPath);
if (outputRelativePath.startsWith(`..${sep}`) || outputRelativePath === ".." || outputRelativePath === "") {
  throw new Error("Runtime ZIP output must be a new file inside dist/.");
}
const fixedDosDate = 33;
const fixedDosTime = 0;
const utf8Flag = 0x0800;
const compressionMethod = 8;
const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1);
  return value >>> 0;
});

/** Calculates CRC-32 required by ZIP headers. */
function crc32(data) {
  let checksum = 0xffffffff;
  for (const byte of data) checksum = crcTable[(checksum ^ byte) & 0xff] ^ (checksum >>> 8);
  return (checksum ^ 0xffffffff) >>> 0;
}

/** Lists regular files in a directory and rejects symbolic links. */
async function collectFiles(root, prefix = "") {
  const files = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const sourcePath = join(root, entry.name);
    const archivePath = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...await collectFiles(sourcePath, archivePath));
    else if (entry.isFile()) files.push({ sourcePath, archivePath });
    else throw new Error(`Unsupported runtime input: ${archivePath}`);
  }
  return files;
}

/** Creates a local header with stable timestamps and attributes. */
function localHeader(name, compressed, source, checksum) {
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(utf8Flag, 6);
  header.writeUInt16LE(compressionMethod, 8);
  header.writeUInt16LE(fixedDosTime, 10);
  header.writeUInt16LE(fixedDosDate, 12);
  header.writeUInt32LE(checksum, 14);
  header.writeUInt32LE(compressed.length, 18);
  header.writeUInt32LE(source.length, 22);
  header.writeUInt16LE(name.length, 26);
  return Buffer.concat([header, name, compressed]);
}

/** Creates the central directory in the same deterministic order as the data. */
function centralHeader(name, compressed, source, checksum, offset) {
  const header = Buffer.alloc(46);
  header.writeUInt32LE(0x02014b50, 0);
  header.writeUInt16LE(0x0314, 4);
  header.writeUInt16LE(20, 6);
  header.writeUInt16LE(utf8Flag, 8);
  header.writeUInt16LE(compressionMethod, 10);
  header.writeUInt16LE(fixedDosTime, 12);
  header.writeUInt16LE(fixedDosDate, 14);
  header.writeUInt32LE(checksum, 16);
  header.writeUInt32LE(compressed.length, 20);
  header.writeUInt32LE(source.length, 24);
  header.writeUInt16LE(name.length, 28);
  header.writeUInt32LE(0o100644 * 0x10000, 38);
  header.writeUInt32LE(offset, 42);
  return Buffer.concat([header, name]);
}

/**
 * Packages the current build without test output, staging state, or installed
 * dependencies. Consumers install the pinned production dependencies with npm.
 */
async function createArchive() {
  const entries = new Map();
  const builtFiles = await collectFiles(join(repositoryRoot, "dist", "src"), "dist/src");
  if (builtFiles.length === 0) throw new Error("Build output is missing dist/src files; run npm run build first.");
  for (const file of builtFiles) entries.set(file.archivePath, await readFile(file.sourcePath));

  const panelPath = join(repositoryRoot, "dist", "panel.html");
  const panelInfo = await lstat(panelPath);
  if (!panelInfo.isFile()) throw new Error("Panel build output is not a regular file: dist/panel.html");
  entries.set("dist/panel.html", await readFile(panelPath));

  for (const name of ["README.md", "LICENSE", "THIRD_PARTY_NOTICES.md", "package.json", "package-lock.json"]) {
    const sourcePath = join(repositoryRoot, name);
    const info = await lstat(sourcePath);
    if (!info.isFile()) throw new Error(`Runtime input is not a regular file: ${name}`);
    const source = await readFile(sourcePath);
    entries.set(name, source);
  }
  const fileList = [...entries.entries()]
    .map(([archivePath, source]) => ({ archivePath, source }))
    .sort((left, right) => left.archivePath < right.archivePath ? -1 : left.archivePath > right.archivePath ? 1 : 0);

  const localParts = [];
  const directoryParts = [];
  let offset = 0;
  for (const file of fileList) {
    const name = Buffer.from(file.archivePath.split(sep).join("/"), "utf8");
    const source = file.source;
    const compressed = deflateRawSync(source, { level: 9 });
    const checksum = crc32(source);
    const local = localHeader(name, compressed, source, checksum);
    localParts.push(local);
    directoryParts.push(centralHeader(name, compressed, source, checksum, offset));
    offset += local.length;
  }

  const directory = Buffer.concat(directoryParts);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(fileList.length, 8);
  end.writeUInt16LE(fileList.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, directory, end]);
}

await mkdir(dirname(outputPath), { recursive: true });
const archive = await createArchive();
await writeFile(outputPath, archive, { flag: "wx" });
console.log(JSON.stringify({
  artifact: relative(repositoryRoot, outputPath).split(sep).join("/"),
  bytes: archive.length,
  sha256: createHash("sha256").update(archive).digest("hex"),
}, null, 2));
