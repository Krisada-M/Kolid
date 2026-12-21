import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { resolveDistToSourceFile, resolveWorkspaceSpecifier } from "./workspace-resolver.js";

export interface TsPathAliases {
  baseUrl: string;
  paths: Record<string, string[]>;
}

const TS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", "/index.ts", "/index.tsx", "/index.js"];
const aliasCache = new Map<string, TsPathAliases | null>();

function stripJsonComments(raw: string): string {
  return raw
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|\s)\/\/.*$/gm, "");
}

function readTsconfigPathsRecursive(
  tsconfigPath: string,
  visited = new Set<string>(),
): TsPathAliases | undefined {
  const absConfig = resolve(tsconfigPath);
  if (visited.has(absConfig) || !existsSync(absConfig)) return undefined;
  visited.add(absConfig);

  try {
    const raw = readFileSync(absConfig, "utf8");
    const parsed = JSON.parse(stripJsonComments(raw)) as {
      extends?: string;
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

    if (typeof parsed.extends === "string" && parsed.extends.startsWith(".")) {
      const parentPath = resolve(configDir, parsed.extends);
      return readTsconfigPathsRecursive(
        parentPath.endsWith(".json") ? parentPath : `${parentPath}.json`,
        visited,
      );
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function loadTsPathAliases(repoRoot: string): TsPathAliases | undefined {
  const absRoot = resolve(repoRoot);
  if (aliasCache.has(absRoot)) {
    return aliasCache.get(absRoot) ?? undefined;
  }

  const aliases =
    readTsconfigPathsRecursive(join(absRoot, "tsconfig.json")) ??
    readTsconfigPathsRecursive(join(absRoot, "tsconfig.base.json"));

  aliasCache.set(absRoot, aliases ?? null);
  return aliases;
}

export function clearTsAliasCache(): void {
  aliasCache.clear();
}

function resolveCandidateFile(repoRoot: string, absBase: string): string | undefined {
  // Map relative `../packages/foo/dist/index.js` imports back to `src/index.ts` when available
  const mappedFromDist = resolveDistToSourceFile(repoRoot, absBase);
  if (mappedFromDist !== undefined) {
    return mappedFromDist;
  }

  const stripped = absBase.replace(/\.(js|jsx|mjs|cjs)$/, "");
  const candidates = [stripped, ...TS_EXTENSIONS.map((ext) => stripped + ext), absBase];
  for (const c of candidates) {
    // A directory import must fall through to its index file.
    if (statSync(c, { throwIfNoEntry: false })?.isFile()) {
      return relative(repoRoot, c).replaceAll("\\", "/");
    }
  }
  return undefined;
}

export function resolveTsImportPath(
  repoRoot: string,
  fromRelativePath: string,
  specifier: string,
  aliases?: TsPathAliases | undefined,
): string | undefined {
  if (specifier.startsWith(".")) {
    const fromDir = dirname(resolve(repoRoot, fromRelativePath));
    return resolveCandidateFile(repoRoot, resolve(fromDir, specifier));
  }

  if (aliases !== undefined) {
    for (const [pattern, targets] of Object.entries(aliases.paths)) {
      const starIdx = pattern.indexOf("*");
      if (starIdx === -1) {
        if (specifier === pattern && targets[0] !== undefined) {
          const hit = resolveCandidateFile(repoRoot, resolve(aliases.baseUrl, targets[0]));
          if (hit !== undefined) return hit;
        }
      } else {
        const prefix = pattern.slice(0, starIdx);
        const suffix = pattern.slice(starIdx + 1);
        if (specifier.startsWith(prefix) && specifier.endsWith(suffix)) {
          const matched = specifier.slice(prefix.length, specifier.length - suffix.length);
          for (const target of targets) {
            const replaced = target.replace("*", matched);
            const hit = resolveCandidateFile(repoRoot, resolve(aliases.baseUrl, replaced));
            if (hit !== undefined) return hit;
          }
        }
      }
    }
  }

  // Fallback to pnpm/npm workspace package resolution (e.g. @kolid/sarif, @kolid/kernel/graph-types)
  return resolveWorkspaceSpecifier(repoRoot, specifier);
}
