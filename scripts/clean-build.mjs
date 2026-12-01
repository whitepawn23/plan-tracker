/**
 * Elimina solo las salidas compiladas que puede dejar obsoletas el compilador.
 * Preserva dist y cualquier evidencia/paquete ajeno a la compilación vigente.
 */
import { rm } from "node:fs/promises";

for (const path of ["dist/src", "dist/tests", "dist/panel.html"]) {
  await rm(path, { recursive: true, force: true });
}
