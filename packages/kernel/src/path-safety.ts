// node:fs (already loaded on hook paths) instead of node:fs/promises keeps the PreToolUse import graph small.
import fs from "node:fs";
import { isAbsolute, posix, relative, resolve, sep, win32 } from "node:path";

/** Lexical check: a non-empty relative path with no absolute, drive, NUL, or `..` component. */
export function isValidRelativeRepoModulePath(modulePath: string): boolean {
  const normalized = modulePath.replaceAll("\\", "/");
  return normalized.trim().length > 0 &&
    !normalized.includes("\0") &&
    !posix.isAbsolute(normalized) &&
    !win32.isAbsolute(modulePath) &&
    !/^[a-z]:/i.test(modulePath) &&
    !normalized.split("/").includes("..");
}

/** Resolves a repository-relative module through symlinks and rejects targets outside `realpath(repoRoot)`. */
export async function resolveSafeRepoModulePath(repoRoot: string, moduleRelPath: string): Promise<string> {
  if (!isValidRelativeRepoModulePath(moduleRelPath)) {
    throw new Error("Plugin module path must be relative and remain inside the repository");
  }
  const root = await fs.promises.realpath(repoRoot);
  const modulePath = await fs.promises.realpath(resolve(root, moduleRelPath.replaceAll("\\", "/")));
  const inside = relative(root, modulePath);
  if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    throw new Error("Plugin module path escapes outside the repository");
  }
  return modulePath;
}
