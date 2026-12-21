import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { readBaseStoreSha } from "./sqlite-compat.js";

export interface SelectedBaseSnapshot {
  /** SHA whose content the readable snapshot at `dbPath` holds. */
  sha: string;
  dbPath: string;
  exists: boolean;
  isShallow: boolean;
  /** Exact merge-base SHA: the only valid write target for a rebuild. */
  targetSha: string;
  targetDbPath: string;
}

export interface PruneReport {
  removedBases: string[];
  keptBases: string[];
}

function tryGit(cwd: string, args: string[]): string | undefined {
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

export function isShallowRepository(repoRoot: string): boolean {
  const out = tryGit(repoRoot, ["rev-parse", "--is-shallow-repository"]);
  return out === "true";
}

export function resolveMergeBaseSha(
  repoRoot: string,
  defaultBaseRef = "origin/main",
  explicitBaseSha?: string | undefined,
): { sha: string; isShallow: boolean } {
  const isShallow = isShallowRepository(repoRoot);
  if (explicitBaseSha !== undefined && explicitBaseSha.trim() !== "") {
    return { sha: explicitBaseSha.trim(), isShallow };
  }
  const headSha = tryGit(repoRoot, ["rev-parse", "HEAD"]) ?? "WORKTREE";
  if (isShallow || headSha === "WORKTREE") {
    return { sha: headSha, isShallow };
  }
  const mb = tryGit(repoRoot, ["merge-base", "HEAD", defaultBaseRef]);
  return { sha: mb !== undefined && mb.length > 0 ? mb : headSha, isShallow };
}

/**
 * Select the nearest ancestor base-<sha>.db snapshot already present in
 * `<cacheRoot>/bases/` using Git commit distance (`rev-list --count`),
 * falling back to the target merge-base SHA if none exists yet.
 *
 * Snapshots are trusted only through the `base_sha` recorded in their `meta` table;
 * stores without it predate commit-pure builds and may hold uncommitted content.
 * The returned snapshot is for reading only: rebuilds must write `targetDbPath`.
 */
export async function selectNearestBaseSnapshot(options: {
  worktreeRoot: string;
  cacheRoot: string;
  defaultBaseRef?: string | undefined;
  explicitBaseSha?: string | undefined;
}): Promise<SelectedBaseSnapshot> {
  const root = resolve(options.worktreeRoot);
  const basesDir = join(options.cacheRoot, "bases");
  const { sha: targetSha, isShallow } = resolveMergeBaseSha(
    root,
    options.defaultBaseRef ?? "origin/main",
    options.explicitBaseSha,
  );

  const exactPath = join(basesDir, `base-${targetSha.slice(0, 12)}.db`);
  const target = { targetSha, targetDbPath: exactPath };
  const missing = { sha: targetSha, dbPath: exactPath, exists: false, isShallow, ...target };
  if (existsSync(exactPath) && readBaseStoreSha(exactPath) === targetSha) {
    return { ...missing, exists: true };
  }

  if (!existsSync(basesDir) || targetSha === "WORKTREE") {
    return missing;
  }

  const entries = await readdir(basesDir);
  let bestSha: string | undefined;
  let bestPath: string | undefined;
  let bestDist = Number.POSITIVE_INFINITY;

  for (const name of entries) {
    if (!/^base-[0-9a-f]{7,40}\.db$/.test(name)) continue;
    const recordedSha = readBaseStoreSha(join(basesDir, name));
    if (recordedSha === undefined) continue;
    const fullCandidate = tryGit(root, ["rev-parse", "--verify", `${recordedSha}^{commit}`]);
    if (fullCandidate === undefined) continue;

    // Check if candidate is an ancestor of HEAD
    const isAncestor = tryGit(root, ["merge-base", "--is-ancestor", fullCandidate, "HEAD"]);
    if (isAncestor === undefined) continue;

    const distRaw = tryGit(root, ["rev-list", "--count", `${fullCandidate}..HEAD`]);
    const dist = distRaw !== undefined ? Number.parseInt(distRaw, 10) : Number.POSITIVE_INFINITY;
    if (Number.isFinite(dist) && dist < bestDist) {
      bestDist = dist;
      bestSha = fullCandidate;
      bestPath = join(basesDir, name);
    }
  }

  if (bestSha !== undefined && bestPath !== undefined) {
    return { sha: bestSha, dbPath: bestPath, exists: true, isShallow, ...target };
  }

  return missing;
}

/**
 * LRU eviction for `<cacheRoot>/bases/base-*.db`, keeping at most `maxSnapshots`
 * most recently accessed/modified base stores (and their -wal/-shm sidecars).
 */
export async function pruneBaseSnapshotsLru(
  cacheRoot: string,
  maxSnapshots = 3,
): Promise<PruneReport> {
  const basesDir = join(cacheRoot, "bases");
  if (!existsSync(basesDir)) {
    return { removedBases: [], keptBases: [] };
  }

  const entries = await readdir(basesDir);
  const dbs: Array<{ name: string; fullPath: string; mtimeMs: number }> = [];

  for (const name of entries) {
    if (!/^base-[0-9a-zA-Z_-]+\.db$/.test(name)) continue;
    const fullPath = join(basesDir, name);
    try {
      const st = await stat(fullPath);
      dbs.push({ name, fullPath, mtimeMs: st.mtimeMs });
    } catch {
      // ignore race
    }
  }

  dbs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const kept = dbs.slice(0, Math.max(1, maxSnapshots));
  const evicted = dbs.slice(Math.max(1, maxSnapshots));

  for (const item of evicted) {
    await rm(item.fullPath, { force: true });
    await rm(`${item.fullPath}-wal`, { force: true });
    await rm(`${item.fullPath}-shm`, { force: true });
  }

  return {
    removedBases: evicted.map((e) => e.name),
    keptBases: kept.map((k) => k.name),
  };
}

/**
 * Prune ephemeral `<cacheRoot>/worktrees/wt-*` directories older than `maxAgeMs`.
 */
export async function pruneStaleWorktreeDeltas(
  cacheRoot: string,
  maxAgeMs = 7 * 24 * 60 * 60 * 1000,
): Promise<string[]> {
  const wtRoot = join(cacheRoot, "worktrees");
  if (!existsSync(wtRoot)) return [];

  const now = Date.now();
  const entries = await readdir(wtRoot, { withFileTypes: true });
  const removed: string[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith("wt-")) continue;
    const dirPath = join(wtRoot, entry.name);
    try {
      const st = await stat(dirPath);
      if (now - st.mtimeMs > maxAgeMs) {
        await rm(dirPath, { recursive: true, force: true });
        removed.push(entry.name);
      }
    } catch {
      // ignore
    }
  }

  return removed;
}
