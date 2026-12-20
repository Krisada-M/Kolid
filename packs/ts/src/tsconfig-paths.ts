import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

export interface TsPathAliases {
  baseUrl: string;
  paths: Record<string, string[]>;
}

const TS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", "/index.ts", "/index.tsx", "/index.js"];

function stripJsonComments(raw: string): string {
  return raw
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|\s)\/\/.*$/gm, "");
}

export function loadTsPathAliases(repoRoot: string): TsPathAliases | undefined {
  const tsconfigPath = join(repoRoot, "tsconfig.json");
  if (!existsSync(tsconfigPath)) return undefined;
  try {
    const raw = readFileSync(tsconfigPath, "utf8");
    const parsed = JSON.parse(stripJsonComments(raw)) as {
      compilerOptions?: {
        baseUrl?: string;
        paths?: Record<string, string[]>;
      };
    };
    const co = parsed.compilerOptions;
    if (co?.paths === undefined) return undefined;
    return {
      baseUrl: resolve(repoRoot, co.baseUrl ?? "."),
      paths: co.paths,
    };
  } catch {
    return undefined;
  }
}

function resolveCandidateFile(repoRoot: string, absBase: string): string | undefined {
  const stripped = absBase.replace(/\.(js|jsx|mjs|cjs)$/, "");
  const candidates = [absBase, stripped, ...TS_EXTENSIONS.map((ext) => stripped + ext)];
  for (const c of candidates) {
    if (existsSync(c)) {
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

  return undefined;
}
