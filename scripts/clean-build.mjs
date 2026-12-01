/**
 * Removes only compiled outputs that the compiler can leave stale.
 * Preserves `dist` and any evidence or package unrelated to the current build.
 */
import { rm } from "node:fs/promises";

for (const path of ["dist/src", "dist/tests", "dist/panel.html"]) {
  await rm(path, { recursive: true, force: true });
}
