import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";

/**
 * Fail-open WorktreeRemove hook: cleans up ephemeral per-worktree delta.db
 * files so parallel /swarm runs do not leak disk space.
 */
export async function runWorktreeRemoveHook(
  cacheRoot: string,
  worktreeHash: string,
): Promise<{ removed: boolean; targetDir: string }> {
  const targetDir = resolve(join(cacheRoot, "worktrees", `wt-${worktreeHash}`));
  try {
    await rm(targetDir, { recursive: true, force: true });
    return { removed: true, targetDir };
  } catch {
    return { removed: false, targetDir };
  }
}
