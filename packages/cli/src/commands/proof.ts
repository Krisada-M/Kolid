import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { affectedFiles, selectTestFiles } from "@kolid/analyze";
import type { KolidProofConfig } from "@kolid/harness";
import { globToRegExp } from "@kolid/harness/policy";
import type { UnifiedReadView } from "@kolid/store";
import { withCurrentGraph } from "./gate-graph.js";
import type { ResolvedWorktreeStorePaths } from "./graph-paths.js";
import { changedRanges, evidencePath, fingerprint, writeJson, type Evidence } from "./proof-state.js";

const DEFAULT_TEST_GLOBS = ["**/*.test.*", "**/*.spec.*", "**/__tests__/**", "**/*_test.go", "**/test_*.py", "**/*_test.py", "**/tests/*.rs"];
/** Files per invocation, to stay below the platform's command-line limit. */
const FILES_PER_RUN = 200;

/** By file adds the tests that only load an edited file, since following functions can miss a call. */
function selectTests(view: UnifiedReadView, changed: readonly string[], proof: KolidProofConfig, paths: ResolvedWorktreeStorePaths, by: "file" | "symbol"): string[] {
  const root = paths.worktreeRoot;
  const read = (path: string): string | undefined => {
    try {
      return readFileSync(join(root, path), "utf8");
    } catch {
      return undefined;
    }
  };
  const globs = (proof.testGlobs ?? DEFAULT_TEST_GLOBS).map(globToRegExp);
  const isTest = (f: string): boolean => globs.some((g) => g.test(f));
  const tests = new Set(selectTestFiles(view, changedRanges(paths, changed), { read, isTest }));
  if (by === "file") for (const f of affectedFiles(view, changed)) if (isTest(f)) tests.add(f);
  return [...tests]
    .filter((f) => lstatSync(join(root, f), { throwIfNoEntry: false })?.isFile() === true)
    .sort();
}

const quote = (arg: string): string => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`);

function expand(command: string, files: readonly string[]): string {
  const dirs = [...new Set(files.map((f) => `./${dirname(f)}`))];
  return command.replaceAll("{files}", files.map(quote).join(" ")).replaceAll("{dirs}", dirs.map(quote).join(" "));
}

export async function runAffectedCommand(cwd: string, options: { json: boolean; byFile: boolean }): Promise<number> {
  return withCurrentGraph(cwd, (view, paths) => {
    const { changed } = fingerprint(paths);
    const proof = paths.config?.proof ?? { command: "" };
    const tests = selectTests(view, changed, proof, paths, options.byFile ? "file" : "symbol");
    process.stdout.write(options.json ? `${JSON.stringify({ changed, tests }, null, 2)}\n` : tests.map((t) => `${t}\n`).join(""));
    return 0;
  });
}

export async function runVerifyCommand(cwd: string): Promise<number> {
  return withCurrentGraph(cwd, (view, paths) => {
    const proof = paths.config?.proof;
    if (proof === undefined) {
      process.stderr.write('kolid verify: set "proof.command" in kolid.json first, for example "pnpm vitest run {files}"\n');
      return 1;
    }
    const before = fingerprint(paths);
    const files = selectTests(view, before.changed, proof, paths, proof.selection ?? "file");
    let exitCode = 0;
    if (files.length === 0) {
      process.stdout.write("[kolid verify] No test reaches the changed files, so nothing ran.\n");
    }
    const takesList = /\{(files|dirs)\}/.test(proof.command);
    const size = takesList ? FILES_PER_RUN : Math.max(files.length, 1);
    for (let i = 0; i < files.length && exitCode === 0; i += size) {
      const command = expand(proof.command, files.slice(i, i + size));
      process.stdout.write(`[kolid verify] ${files.length} affected test file(s): ${command}\n`);
      const run = spawnSync(command, { cwd: paths.worktreeRoot, shell: true, stdio: "inherit" });
      exitCode = run.status ?? 1;
    }
    if (fingerprint(paths).stamp !== before.stamp) {
      process.stderr.write("kolid verify: files changed while the tests ran; run it again\n");
      return 1;
    }
    const evidence: Evidence = { stamp: before.stamp, command: proof.command, exitCode, files, at: new Date().toISOString() };
    writeJson(evidencePath(paths, "evidence"), evidence);
    process.stdout.write(`[kolid verify] ${exitCode === 0 ? "passed" : `failed (exit ${exitCode})`}; recorded for this exact code.\n`);
    return exitCode;
  });
}
