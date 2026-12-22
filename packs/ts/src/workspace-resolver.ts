import { join, resolve } from "node:path";
import type { RepoFiles } from "@kolid/kernel/graph-types";
import { diskFiles, repoPath } from "./repo-files.js";

export interface WorkspacePackageEntry {
  name: string;
  dirAbs: string;
  main?: string | undefined;
  exportsMap: Record<string, string>;
}

const workspaceCache = new Map<RepoFiles, Map<string, WorkspacePackageEntry>>();

const SOURCE_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", "/index.ts", "/index.tsx", "/index.js"];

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

function parseWorkspaceGlobs(files: RepoFiles): string[] {
  const raw = files.read("pnpm-workspace.yaml");
  if (raw !== undefined) {
    const globs: string[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const m = /^\s*-\s*["']?([^"'#]+?)["']?\s*$/.exec(line);
      if (m?.[1] !== undefined) {
        globs.push(m[1].trim());
      }
    }
    if (globs.length > 0) return globs;
  }

  const rootPkg = files.read("package.json");
  if (rootPkg !== undefined) {
    try {
      const parsed = JSON.parse(rootPkg) as {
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

function expandWorkspaceDirs(repoRoot: string, patterns: readonly string[], files: RepoFiles): string[] {
  const dirs: string[] = [];
  for (const rawPattern of patterns) {
    const pattern = rawPattern.replace(/\/$/, "");
    if (pattern.endsWith("/*")) {
      const parent = join(repoRoot, pattern.slice(0, -2));
      for (const name of files.subdirectories(repoPath(repoRoot, parent))) {
        dirs.push(join(parent, name));
      }
    } else if (!pattern.includes("*")) {
      const exact = join(repoRoot, pattern);
      if (files.isDirectory(repoPath(repoRoot, exact))) {
        dirs.push(exact);
      }
    }
  }
  return dirs;
}

export function loadWorkspacePackages(
  repoRoot: string,
  files = diskFiles(repoRoot),
): Map<string, WorkspacePackageEntry> {
  const absRoot = resolve(repoRoot);
  const cached = workspaceCache.get(files);
  if (cached !== undefined) {
    return cached;
  }

  const result = new Map<string, WorkspacePackageEntry>();
  const globs = parseWorkspaceGlobs(files);
  const dirs = expandWorkspaceDirs(absRoot, globs, files);

  for (const dirAbs of dirs) {
    const manifest = files.read(repoPath(absRoot, join(dirAbs, "package.json")));
    if (manifest === undefined) continue;
    try {
      const parsed = JSON.parse(manifest) as {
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

  workspaceCache.set(files, result);
  return result;
}

export function clearWorkspaceCache(): void {
  workspaceCache.clear();
}

/**
 * Map a compiled `/dist/...js` or `/dist/...d.ts` absolute path back to its
 * TypeScript source file under `/src/...ts` when present.
 */
export function resolveDistToSourceFile(
  repoRoot: string,
  absPath: string,
  files = diskFiles(repoRoot),
): string | undefined {
  const normalized = absPath.replaceAll("\\", "/");
  const distIdx = normalized.lastIndexOf("/dist/");
  if (distIdx === -1) return undefined;

  const srcCandidateBase =
    normalized.slice(0, distIdx) +
    "/src/" +
    normalized.slice(distIdx + "/dist/".length).replace(/(\.d\.ts|\.(?:m|c)?js|\.jsx)$/, "");

  for (const ext of SOURCE_EXTS) {
    const path = repoPath(repoRoot, srcCandidateBase + ext);
    if (files.isFile(path)) {
      return path;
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
  files = diskFiles(repoRoot),
): string | undefined {
  if (specifier.startsWith(".") || specifier.startsWith("/")) {
    return undefined;
  }

  const packages = loadWorkspacePackages(repoRoot, files);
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
  const fromDist = resolveDistToSourceFile(repoRoot, targetAbs, files);
  if (fromDist !== undefined) return fromDist;

  const stripped = targetAbs.replace(/(\.d\.ts|\.(?:m|c)?js|\.jsx)$/, "");
  for (const candidate of [targetAbs, ...SOURCE_EXTS.map((ext) => stripped + ext)]) {
    const path = repoPath(repoRoot, candidate);
    if (files.isFile(path)) {
      return path;
    }
  }

  // An unbuilt entry such as `dist/shared.esm.js` names no source file; the package's index does.
  const index = subpath === "." ? ["src/index.ts", "src/index.tsx", "index.ts"] : [];
  return index.map((f) => repoPath(repoRoot, join(entry.dirAbs, f))).find((path) => files.isFile(path));
}
