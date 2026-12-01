/** Huella determinista del runtime compilado incluido en las mediciones. */
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

/** Identifica el encuadre aplicado a rutas, longitudes y contenido de módulos. */
export const RUNTIME_FINGERPRINT_ALGORITHM = "sha256-dist-src-js-path-length-content-v2";

/**
 * Calcula SHA-256 sobre todos los módulos JavaScript del runtime.
 * Las rutas relativas se ordenan lexicográficamente y cada entrada se codifica
 * con ruta UTF-8, byte NUL, longitud uint64 big-endian y contenido íntegro.
 * @param runtimeRoot Raíz de `dist/src` de la compilación que se medirá.
 * @returns Digest hexadecimal que cambia ante cambios de ruta o contenido.
 */
export async function fingerprintRuntime(runtimeRoot) {
  /** Enumera módulos sin seguir enlaces y conserva solo archivos JavaScript. */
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
