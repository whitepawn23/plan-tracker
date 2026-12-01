/** Deterministic fingerprint of the compiled runtime included in measurements. */
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

/** Identifies the framing applied to module paths, lengths, and content. */
export const RUNTIME_FINGERPRINT_ALGORITHM = "sha256-dist-src-js-path-length-content-v2";

/**
 * Calculates SHA-256 across every JavaScript module in the runtime.
 * Relative paths are sorted lexicographically, and each entry is encoded as
 * UTF-8 path, NUL byte, uint64 big-endian length, and complete content.
 * @param runtimeRoot `dist/src` root for the build to measure.
 * @returns Hexadecimal digest that changes when paths or content change.
 */
export async function fingerprintRuntime(runtimeRoot) {
  /** Lists modules without following links and retains JavaScript files only. */
  async function modules(directory, prefix = "") {
    const entries = await readdir(directory, { withFileTypes: true });
    const files = [];
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) files.push(...await modules(join(directory, entry.name), relative));
      else if (entry.isFile() && entry.name.endsWith(".js")) files.push(relative);
    }
    return files;
  }

  const digest = createHash("sha256");
  for (const relativePath of (await modules(runtimeRoot)).sort()) {
    const pathBytes = Buffer.from(relativePath.replaceAll("\\", "/"), "utf8");
    const content = await readFile(join(runtimeRoot, relativePath));
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(content.byteLength));
    digest.update(pathBytes).update(Buffer.from([0])).update(length).update(content);
  }
  return digest.digest("hex");
}
