import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

export interface WorkspacePackageEntry {
  name: string;
  dirAbs: string;
  main?: string | undefined;
  exportsMap: Record<string, string>;
}

const workspaceCache = new Map<string, Map<string, WorkspacePackageEntry>>();

const SOURCE_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", "/index.ts", "/index.tsx", "/index.js"];

function extractExportTarget(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "object" && value !== null) {
    const obj = value as Record<string, unknown>;
    for (const key of ["import", "default", "types", "require"]) {
      const hit = extractExportTarget(obj[key]);
      if (hit !== undefined) return hit;
    }
  }
  return undefined;
}

function parseWorkspaceGlobs(repoRoot: string): string[] {
  const pnpmYaml = join(repoRoot, "pnpm-workspace.yaml");
  if (existsSync(pnpmYaml)) {
    try {
      const raw = readFileSync(pnpmYaml, "utf8");
      const globs: string[] = [];
      for (const line of raw.split(/\r?\n/)) {
        const m = /^\s*-\s*["']?([^"'#]+?)["']?\s*$/.exec(line);
        if (m?.[1] !== undefined) {
          globs.push(m[1].trim());
        }
      }
      if (globs.length > 0) return globs;
    } catch {
      // fallback below
    }
  }

  const rootPkg = join(repoRoot, "package.json");
  if (existsSync(rootPkg)) {
    try {
      const parsed = JSON.parse(readFileSync(rootPkg, "utf8")) as {
        workspaces?: string[] | { packages?: string[] };
      };
      if (Array.isArray(parsed.workspaces)) {
        return parsed.workspaces;
      }
      if (Array.isArray(parsed.workspaces?.packages)) {
        return parsed.workspaces.packages;
      }
    } catch {
      // fallback below
    }
  }

  return ["packages/*", "packs/*", "apps/*"];
}

function expandWorkspaceDirs(repoRoot: string, patterns: readonly string[]): string[] {
  const dirs: string[] = [];
  for (const rawPattern of patterns) {
    const pattern = rawPattern.replace(/\/$/, "");
    if (pattern.endsWith("/*")) {
      const parent = join(repoRoot, pattern.slice(0, -2));
      if (!existsSync(parent)) continue;
      try {
        for (const entry of readdirSync(parent, { withFileTypes: true })) {
          if (entry.isDirectory()) {
            dirs.push(join(parent, entry.name));
          }
        }
      } catch {
        // ignore unreadable dir
      }
    } else if (!pattern.includes("*")) {
      const exact = join(repoRoot, pattern);
      if (existsSync(exact)) {
        try {
          if (statSync(exact).isDirectory()) {
            dirs.push(exact);
          }
        } catch {
          // ignore
        }
      }
    }
  }
  return dirs;
}

export function loadWorkspacePackages(repoRoot: string): Map<string, WorkspacePackageEntry> {
  const absRoot = resolve(repoRoot);
  const cached = workspaceCache.get(absRoot);
  if (cached !== undefined) {
    return cached;
  }

  const result = new Map<string, WorkspacePackageEntry>();
  const globs = parseWorkspaceGlobs(absRoot);
  const dirs = expandWorkspaceDirs(absRoot, globs);

  for (const dirAbs of dirs) {
    const pkgPath = join(dirAbs, "package.json");
    if (!existsSync(pkgPath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        name?: string;
        main?: string;
        exports?: string | Record<string, unknown>;
      };
      if (typeof parsed.name !== "string" || parsed.name.trim() === "") continue;

      const exportsMap: Record<string, string> = {};
      if (typeof parsed.exports === "string") {
        exportsMap["."] = parsed.exports;
      } else if (typeof parsed.exports === "object" && parsed.exports !== null) {
        const expObj = parsed.exports as Record<string, unknown>;
        const keys = Object.keys(expObj);
        if (keys.some((k) => k.startsWith("."))) {
          for (const [subpath, target] of Object.entries(expObj)) {
            const resolvedTarget = extractExportTarget(target);
            if (resolvedTarget !== undefined) {
              exportsMap[subpath] = resolvedTarget;
            }
          }
        } else {
          const rootTarget = extractExportTarget(expObj);
          if (rootTarget !== undefined) {
            exportsMap["."] = rootTarget;
          }
        }
      }

      result.set(parsed.name, {
        name: parsed.name,
        dirAbs,
        main: typeof parsed.main === "string" ? parsed.main : undefined,
        exportsMap,
      });
    } catch {
      // ignore invalid package.json
    }
  }

  workspaceCache.set(absRoot, result);
  return result;
}

export function clearWorkspaceCache(): void {
  workspaceCache.clear();
}

/**
 * Map a compiled `/dist/...js` or `/dist/...d.ts` absolute path back to its
 * TypeScript source file under `/src/...ts` when present.
 */
export function resolveDistToSourceFile(repoRoot: string, absPath: string): string | undefined {
  const normalized = absPath.replaceAll("\\", "/");
  const distIdx = normalized.lastIndexOf("/dist/");
  if (distIdx === -1) return undefined;

  const srcCandidateBase =
    normalized.slice(0, distIdx) +
    "/src/" +
    normalized.slice(distIdx + "/dist/".length).replace(/(\.d\.ts|\.(?:m|c)?js|\.jsx)$/, "");

  for (const ext of SOURCE_EXTS) {
    const full = srcCandidateBase + ext;
    if (existsSync(full)) {
      return relative(repoRoot, full).replaceAll("\\", "/");
    }
  }
  return undefined;
}

/**
 * Resolve a workspace bare specifier (e.g. `@kolid/sarif` or `@kolid/kernel/graph-types`)
 * to its source file path relative to `repoRoot`.
 */
export function resolveWorkspaceSpecifier(
  repoRoot: string,
  specifier: string,
): string | undefined {
  if (specifier.startsWith(".") || specifier.startsWith("/")) {
    return undefined;
  }

  const packages = loadWorkspacePackages(repoRoot);
  if (packages.size === 0) return undefined;

  let pkgName: string;
  let subpath: string;

  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    if (parts.length < 2) return undefined;
    pkgName = `${parts[0]}/${parts[1]}`;
    subpath = parts.length > 2 ? `./${parts.slice(2).join("/")}` : ".";
  } else {
    const parts = specifier.split("/");
    pkgName = parts[0] ?? "";
    subpath = parts.length > 1 ? `./${parts.slice(1).join("/")}` : ".";
  }

  const entry = packages.get(pkgName);
  if (entry === undefined) return undefined;

  const targetRel =
    entry.exportsMap[subpath] ??
    (subpath === "." ? entry.main : undefined) ??
    (subpath === "." ? "./src/index.ts" : `./src/${subpath.slice(2)}.ts`);

  const targetAbs = resolve(entry.dirAbs, targetRel);

  // Prefer mapping dist/ -> src/ so graph edges point to TS source files
  const fromDist = resolveDistToSourceFile(repoRoot, targetAbs);
  if (fromDist !== undefined) return fromDist;

  const stripped = targetAbs.replace(/(\.d\.ts|\.(?:m|c)?js|\.jsx)$/, "");
  for (const candidate of [targetAbs, ...SOURCE_EXTS.map((ext) => stripped + ext)]) {
    if (existsSync(candidate)) {
      return relative(repoRoot, candidate).replaceAll("\\", "/");
    }
  }

  return undefined;
}
