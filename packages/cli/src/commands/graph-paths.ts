import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { readKolidConfig, type KolidConfig } from "@kolid/harness/config-safety";
import {
  hashPathKey,
  isShallowRepository,
  resolveCacheRoot,
  selectNearestBaseSnapshot,
} from "@kolid/store";

export interface ResolvedWorktreeStorePaths {
  worktreeRoot: string;
  cacheRoot: string;
  usedFallback: boolean;
  /** Readable snapshot (exact merge-base, else nearest verified ancestor). */
  baseSha: string;
  baseDbPath: string;
  baseExists: boolean;
  /** Exact merge-base snapshot that `kolid index` (re)builds; never a fallback. */
  indexBaseSha: string;
  indexBaseDbPath: string;
  isShallow: boolean;
  deltaDbPath: string;
  worktreeHash: string;
  /** `kolid.json` of the worktree; `baseRef` already applied to the paths above. */
  config: KolidConfig | undefined;
}

export function tryGit(cwd: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
}

/** What `baseRef` means when kolid.json does not say. */
export const DEFAULT_BASE_REF = "origin/main";
/** Where the main line usually is. */
const USUAL_BASES = ["origin/HEAD", "origin/main", "origin/master", "main", "master"];

export const commitExists = (cwd: string, ref: string): boolean =>
  tryGit(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]) !== undefined;

/** Name of the default branch, or undefined when nothing here has a usual name. */
export function usualBase(cwd: string): string | undefined {
  const ref = USUAL_BASES.find((r) => commitExists(cwd, r));
  return ref === "origin/HEAD" ? tryGit(cwd, ["rev-parse", "--abbrev-ref", ref]) : ref;
}

/**
 * Why committed work cannot be seen here, and what to do about it. The paths below then use HEAD as the base:
 * enough to read the graph, but a gate would compare the work with itself and find nothing.
 */
export function missingBase(root: string, config: KolidConfig | undefined): { why: string; fix: string } | undefined {
  if (config === undefined) return undefined;
  if (isShallowRepository(root)) return { why: "this is a shallow clone, so committed work is not checked", fix: "git fetch --unshallow" };
  const ref = config.baseRef ?? DEFAULT_BASE_REF;
  if (tryGit(root, ["merge-base", "HEAD", ref]) !== undefined || !commitExists(root, "HEAD")) return undefined;
  if (commitExists(root, ref)) {
    return { why: `baseRef "${ref}" shares no history with this branch, so committed work is not checked`, fix: `rebase onto "${ref}", or set "baseRef" in kolid.json to the branch this one started from` };
  }
  const usual = usualBase(root);
  return {
    why: `baseRef "${ref}" does not exist here, so committed work is not checked`,
    // A clone of one branch has no default branch at all; its kolid.json may well be right.
    fix: usual === undefined ? 'fetch that branch, or set "baseRef" in kolid.json to your default branch' : `set "baseRef" in kolid.json to "${usual}"`,
  };
}

export async function resolveWorktreeStorePaths(
  cwd: string,
  explicitBaseSha?: string | undefined,
): Promise<ResolvedWorktreeStorePaths> {
  const worktreeRoot = tryGit(cwd, ["rev-parse", "--show-toplevel"]) ?? resolve(cwd);
  const config = readKolidConfig(worktreeRoot);
  const gitCommonRaw = tryGit(worktreeRoot, ["rev-parse", "--git-common-dir"]);
  const gitCommonDir =
    gitCommonRaw !== undefined ? resolve(worktreeRoot, gitCommonRaw) : undefined;

  const { cacheRoot, usedFallback } = resolveCacheRoot(worktreeRoot, gitCommonDir);
  const worktreeHash = hashPathKey(resolve(worktreeRoot));

  const selected = await selectNearestBaseSnapshot({
    worktreeRoot,
    cacheRoot,
    defaultBaseRef: config?.baseRef,
    explicitBaseSha,
  });

  return {
    worktreeRoot,
    cacheRoot,
    usedFallback,
    baseSha: selected.sha,
    baseDbPath: selected.dbPath,
    baseExists: selected.exists,
    indexBaseSha: selected.targetSha,
    indexBaseDbPath: selected.targetDbPath,
    isShallow: selected.isShallow,
    deltaDbPath: join(cacheRoot, "worktrees", `wt-${worktreeHash}`, "delta.db"),
    worktreeHash,
    config,
  };
}
