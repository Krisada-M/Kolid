import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ChangedFile } from "@kolid/analyze";
import { readKolidConfig, writeFileAtomic, type KolidProofConfig } from "@kolid/harness";
import { changedLines } from "@kolid/store";
import { resolveWorktreeStorePaths, type ResolvedWorktreeStorePaths } from "./graph-paths.js";
import { isApproved, weakerGate } from "./settings.js";

export const DEFAULT_TEST_GLOBS = ["**/*.test.*", "**/*.spec.*", "**/__tests__/**", "**/*_test.go", "**/test_*.py", "**/*_test.py", "**/tests/*.rs"];

export interface Evidence {
  /** Fingerprint of every change since the base, except prose. */
  stamp: string;
  command: string;
  exitCode: number;
  files: string[];
  at: string;
  /** Mistakes put into the change that no test noticed. */
  unnoticed?: string[] | undefined;
}

function git(root: string, args: string[]): Buffer {
  return execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1024 * 1024 * 1024 });
}

function isRepository(root: string): boolean {
  try {
    git(root, ["rev-parse", "--git-dir"]);
    return true;
  } catch {
    return false;
  }
}

const NOT_CODE = [":(exclude,glob)**/*.md", ":(exclude,top).kolid"];

/** Changed paths since the merge base, with prose left out: editing a README does not undo a test run. */
function changedPaths(paths: ResolvedWorktreeStorePaths): { tracked: string[]; untracked: string[] } {
  if (!isRepository(paths.worktreeRoot)) throw new Error(`${paths.worktreeRoot} is not a Git repository, so there is no change to look at`);
  const list = (args: string[]): string[] => git(paths.worktreeRoot, args).toString("utf8").split("\0").filter((p) => p !== "");
  return {
    tracked: paths.indexBaseSha === "WORKTREE" ? [] : list(["diff", "--name-only", "--no-renames", "-z", paths.indexBaseSha, "--", ".", ...NOT_CODE]),
    untracked: list(["ls-files", "--others", "--exclude-standard", "-z", "--", ".", ...NOT_CODE]),
  };
}

export function fingerprint(paths: ResolvedWorktreeStorePaths): { stamp: string; changed: string[] } {
  const { tracked, untracked } = changedPaths(paths);
  const changed = [...new Set([...tracked, ...untracked])].sort();
  const hash = createHash("sha256").update(paths.indexBaseSha);
  for (const file of changed) {
    const abs = join(paths.worktreeRoot, file);
    const stat = lstatSync(abs, { throwIfNoEntry: false });
    hash.update(`\0${file}\0`);
    if (stat?.isSymbolicLink()) hash.update(readlinkSync(abs));
    else if (stat?.isFile()) hash.update(createHash("sha256").update(readFileSync(abs)).digest());
    else hash.update("absent");
  }
  return { stamp: hash.digest("hex"), changed };
}

/** Changed lines of each file as it is now. A new or unreadable file has no ranges: all of it changed. */
export function changedRanges(paths: ResolvedWorktreeStorePaths, changed: readonly string[]): ChangedFile[] {
  if (paths.indexBaseSha === "WORKTREE") return changed.map((path) => ({ path }));
  const ranges = changedLines(paths.worktreeRoot, paths.indexBaseSha, NOT_CODE);
  return changed.map((path) => ({ path, ranges: ranges?.get(path) }));
}

export const evidencePath = (paths: ResolvedWorktreeStorePaths, kind: "evidence" | "waived"): string =>
  join(paths.cacheRoot, "proof", `${kind}-${paths.worktreeHash}.json`);

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

export function writeJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileAtomic(file, `${JSON.stringify(value)}\n`);
}

/** The command the base branch agreed on; a changed one could be anything, `true` included. */
function agreedCommand(paths: ResolvedWorktreeStorePaths): string | undefined {
  try {
    const raw = git(paths.worktreeRoot, ["show", `${paths.indexBaseSha}:kolid.json`]).toString("utf8");
    return (JSON.parse(raw) as { proof?: KolidProofConfig }).proof?.command;
  } catch {
    return undefined;
  }
}

export interface ProofVerdict {
  /** Why the work is not proven, or undefined when it is. */
  missing?: string | undefined;
  note?: string | undefined;
  /** Accept this exact code without proof, so an unresolvable block is not repeated every turn. */
  waive(): void;
}

/** Runs nothing from the repository: it only compares recorded evidence with the current code. */
export async function checkProof(cwd: string): Promise<ProofVerdict | undefined> {
  const proof = readKolidConfig(cwd)?.proof;
  if (proof === undefined) return undefined;
  const paths = await resolveWorktreeStorePaths(cwd);
  const { stamp, changed } = fingerprint(paths);
  const waive = (): void => writeJson(evidencePath(paths, "waived"), { stamp });
  if (changed.length === 0 || readJson<{ stamp?: string }>(evidencePath(paths, "waived"))?.stamp === stamp) return { waive };

  const evidence = readJson<Evidence>(evidencePath(paths, "evidence"));
  const agreed = agreedCommand(paths);
  if (evidence === undefined) return { missing: "the affected tests have not been run", waive };
  if (evidence.stamp !== stamp) return { missing: "the code changed after the last test run", waive };
  if (agreed !== undefined && evidence.command !== agreed && !(evidence.command === proof.command && isApproved(paths.worktreeRoot, weakerGate(paths)))) {
    return { missing: `"proof.command" differs from the base branch ("${agreed}"); a person has to approve that change`, waive };
  }
  if (evidence.exitCode !== 0) return { missing: `the affected tests failed (exit ${evidence.exitCode})`, waive };
  if (evidence.files.length === 0) return { note: "no test reaches the changed files", waive };
  const { unnoticed = [] } = evidence;
  return unnoticed.length === 0 ? { waive } : { note: `the tests pass but do not notice ${unnoticed.length} mistake(s) put into this change, such as ${unnoticed[0]}`, waive };
}
