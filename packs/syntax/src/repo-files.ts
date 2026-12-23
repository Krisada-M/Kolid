import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { RepoFiles } from "@kolid/kernel/graph-types";

const views = new Map<string, RepoFiles>();

/** `abs` as a `RepoFiles` path. */
export function repoPath(repoRoot: string, abs: string): string {
  return relative(repoRoot, abs).replaceAll("\\", "/");
}

/** The worktree as `RepoFiles`; one instance per root, so it can key resolver caches. */
export function diskFiles(repoRoot: string): RepoFiles {
  const root = resolve(repoRoot);
  let view = views.get(root);
  if (view === undefined) {
    const stat = (path: string) => statSync(join(root, path), { throwIfNoEntry: false });
    view = {
      isFile: (path) => stat(path)?.isFile() === true,
      isDirectory: (path) => stat(path)?.isDirectory() === true,
      subdirectories(path) {
        try {
          return readdirSync(join(root, path), { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name);
        } catch {
          return [];
        }
      },
      filesIn(path) {
        try {
          return readdirSync(join(root, path), { withFileTypes: true })
            .filter((entry) => entry.isFile())
            .map((entry) => entry.name);
        } catch {
          return [];
        }
      },
      read(path) {
        try {
          return readFileSync(join(root, path), "utf8");
        } catch {
          return undefined;
        }
      },
    };
    views.set(root, view);
  }
  return view;
}
