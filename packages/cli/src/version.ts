import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Version of the installed package, found above this file in the npm bundle and in the source tree alike. */
export function kolidVersion(): string {
  for (let dir = dirname(fileURLToPath(import.meta.url)); ; dir = dirname(dir)) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: string; version?: string };
      if (pkg.name === "@krisada-m/kolid" && pkg.version !== undefined) return pkg.version;
    } catch {
      // No package.json here.
    }
    if (dir === dirname(dir)) return "unknown";
  }
}
