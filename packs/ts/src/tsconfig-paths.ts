import { dirname, join, resolve } from "node:path";
import type { RepoFiles } from "@kolid/kernel/graph-types";
import { diskFiles, repoPath } from "./repo-files.js";
import { resolveDistToSourceFile, resolveWorkspaceSpecifier } from "./workspace-resolver.js";

export interface TsPathAliases {
  baseUrl: string;
  paths: Record<string, string[]>;
}

const TS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", "/index.ts", "/index.tsx", "/index.js"];
const aliasCache = new Map<RepoFiles, TsPathAliases | null>();

// Strips comments and trailing commas but leaves strings alone: "packages/*/src" holds no comment.
function toStrictJson(raw: string): string {
  const string = String.raw`"(?:\\.|[^"\\])*"`;
  return raw
    .replace(new RegExp(String.raw`${string}|//[^\n]*|/\*[\s\S]*?\*/`, "g"), (m) => (m.startsWith('"') ? m : ""))
    .replace(new RegExp(String.raw`${string}|,(?=\s*[}\]])`, "g"), (m) => (m === "," ? "" : m));
}

function readTsconfigPathsRecursive(
  repoRoot: string,
  tsconfigPath: string,
  files: RepoFiles,
  visited = new Set<string>(),
): TsPathAliases | undefined {
  const absConfig = resolve(tsconfigPath);
  if (visited.has(absConfig)) return undefined;
  visited.add(absConfig);

  try {
    const raw = files.read(repoPath(repoRoot, absConfig));
    if (raw === undefined) return undefined;
    const parsed = JSON.parse(toStrictJson(raw)) as {
      extends?: string | string[];
      compilerOptions?: {
        baseUrl?: string;
        paths?: Record<string, string[]>;
      };
    };

    const configDir = dirname(absConfig);
    const co = parsed.compilerOptions;
    if (co?.paths !== undefined) {
      return {
        baseUrl: resolve(configDir, co.baseUrl ?? "."),
        paths: co.paths,
      };
    }

    // Later entries win, and a package name such as "@tsconfig/node22" never holds repo paths.
    for (const parent of [parsed.extends ?? []].flat().reverse()) {
      if (!parent.startsWith(".")) continue;
      const parentPath = resolve(configDir, parent);
      const inherited = readTsconfigPathsRecursive(
        repoRoot,
        parentPath.endsWith(".json") ? parentPath : `${parentPath}.json`,
        files,
        visited,
      );
      if (inherited !== undefined) return inherited;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function loadTsPathAliases(repoRoot: string, files = diskFiles(repoRoot)): TsPathAliases | undefined {
  const absRoot = resolve(repoRoot);
  if (aliasCache.has(files)) {
    return aliasCache.get(files) ?? undefined;
  }

  const aliases =
    readTsconfigPathsRecursive(absRoot, join(absRoot, "tsconfig.json"), files) ??
    readTsconfigPathsRecursive(absRoot, join(absRoot, "tsconfig.base.json"), files);

  aliasCache.set(files, aliases ?? null);
  return aliases;
}

let nearestCache = new WeakMap<RepoFiles, Map<string, TsPathAliases | undefined>>();

/** Aliases of the closest `tsconfig.json` that declares or inherits `paths`, else the root's. */
export function tsPathAliasesFor(
  repoRoot: string,
  fromRelativePath: string,
  files = diskFiles(repoRoot),
): TsPathAliases | undefined {
  let byDir = nearestCache.get(files);
  if (byDir === undefined) nearestCache.set(files, (byDir = new Map()));
  const dir = dirname(fromRelativePath);
  if (dir === "." || dir === "") return loadTsPathAliases(repoRoot, files);
  if (!byDir.has(dir)) {
    const config = `${dir}/tsconfig.json`;
    const own = files.isFile(config)
      ? readTsconfigPathsRecursive(resolve(repoRoot), join(resolve(repoRoot), config), files)
      : undefined;
    byDir.set(dir, own ?? tsPathAliasesFor(repoRoot, dir, files));
  }
  return byDir.get(dir);
}

export function clearTsAliasCache(): void {
  aliasCache.clear();
  nearestCache = new WeakMap();
}

function resolveCandidateFile(repoRoot: string, absBase: string, files: RepoFiles): string | undefined {
  // Map relative `../packages/foo/dist/index.js` imports back to `src/index.ts` when available
  const mappedFromDist = resolveDistToSourceFile(repoRoot, absBase, files);
  if (mappedFromDist !== undefined) {
    return mappedFromDist;
  }

  const stripped = absBase.replace(/\.(js|jsx|mjs|cjs)$/, "");
  const candidates = [stripped, ...TS_EXTENSIONS.map((ext) => stripped + ext), absBase];
  for (const c of candidates) {
    // A directory import must fall through to its index file.
    const path = repoPath(repoRoot, c);
    if (files.isFile(path)) {
      return path;
    }
  }
  return undefined;
}

export function resolveTsImportPath(
  repoRoot: string,
  fromRelativePath: string,
  specifier: string,
  aliases?: TsPathAliases | undefined,
  files = diskFiles(repoRoot),
): string | undefined {
  if (specifier.startsWith(".")) {
    const fromDir = dirname(resolve(repoRoot, fromRelativePath));
    return resolveCandidateFile(repoRoot, resolve(fromDir, specifier), files);
  }

  if (aliases !== undefined) {
    // Like tsc: an exact pattern first, then the longest prefix.
    const rank = (p: string): number => (p.includes("*") ? p.indexOf("*") : Number.POSITIVE_INFINITY);
    const patterns = Object.entries(aliases.paths).sort(([a], [b]) => (rank(a) === rank(b) ? 0 : rank(b) - rank(a)));
    for (const [pattern, targets] of patterns) {
      const starIdx = pattern.indexOf("*");
      if (starIdx === -1) {
        if (specifier === pattern && targets[0] !== undefined) {
          const hit = resolveCandidateFile(repoRoot, resolve(aliases.baseUrl, targets[0]), files);
          if (hit !== undefined) return hit;
        }
      } else {
        const prefix = pattern.slice(0, starIdx);
        const suffix = pattern.slice(starIdx + 1);
        if (specifier.startsWith(prefix) && specifier.endsWith(suffix)) {
          const matched = specifier.slice(prefix.length, specifier.length - suffix.length);
          for (const target of targets) {
            const replaced = target.replace("*", matched);
            const hit = resolveCandidateFile(repoRoot, resolve(aliases.baseUrl, replaced), files);
            if (hit !== undefined) return hit;
          }
        }
      }
    }
  }

  // Fallback to pnpm/npm workspace package resolution (e.g. @kolid/sarif, @kolid/kernel/graph-types)
  return resolveWorkspaceSpecifier(repoRoot, specifier, files);
}
