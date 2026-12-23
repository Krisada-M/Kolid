import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ChangedFile, LineRange } from "@kolid/analyze";
import { readKolidConfig, writeFileAtomic, type KolidProofConfig } from "@kolid/harness";
import { resolveWorktreeStorePaths, type ResolvedWorktreeStorePaths } from "./graph-paths.js";

export interface Evidence {
  /** Fingerprint of every change since the base, except prose. */
  stamp: string;
  command: string;
  exitCode: number;
  files: string[];
  at: string;
}

function git(root: string, args: string[]): Buffer {
  return execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1024 * 1024 * 1024 });
}

const NOT_CODE = [":(exclude,glob)**/*.md", ":(exclude,top).kolid"];

/** Changed paths since the merge base, with prose left out: editing a README does not undo a test run. */
function changedPaths(paths: ResolvedWorktreeStorePaths): { tracked: string[]; untracked: string[] } {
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
  const ranges = new Map<string, LineRange[]>();
  let current: LineRange[] | undefined;
  const diff = git(paths.worktreeRoot, [
    "-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-color", "--no-renames", "--unified=0", "--src-prefix=a/", "--dst-prefix=b/",
    paths.indexBaseSha, "--", ".", ...NOT_CODE,
  ]).toString("utf8");
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) current = undefined;
    // A deleted or new file has /dev/null on one side and stays whole.
    else if (line.startsWith("--- ")) current = line === "--- /dev/null" ? undefined : [];
    else if (line.startsWith("+++ b/") && current !== undefined) ranges.set(line.slice(6).replace(/\t$/, ""), current);
    else if (line.startsWith("@@ ") && current !== undefined) {
      const at = /\+(\d+)(?:,(\d+))? @@/.exec(line);
      if (at === null) continue;
      const start = Number(at[1]);
      const count = at[2] === undefined ? 1 : Number(at[2]);
      // Nothing is left of a pure deletion, so the lines on both sides of it stand in.
      current.push(count === 0 ? { start: Math.max(start, 1), end: start + 1 } : { start, end: start + count - 1 });
    }
  }
  return changed.map((path) => ({ path, ranges: ranges.get(path) }));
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
  if (agreed !== undefined && evidence.command !== agreed) {
    return { missing: `"proof.command" differs from the base branch ("${agreed}"); a person has to approve that change`, waive };
  }
  if (evidence.exitCode !== 0) return { missing: `the affected tests failed (exit ${evidence.exitCode})`, waive };
  return evidence.files.length === 0 ? { note: "no test reaches the changed files", waive } : { waive };
}
