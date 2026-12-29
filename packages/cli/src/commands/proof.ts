import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { affectedFiles, selectTestFiles } from "@kolid/analyze";
import type { KolidProofConfig } from "@kolid/harness";
import { globToRegExp } from "@kolid/harness/policy";
import type { UnifiedReadView } from "@kolid/store";
import { withCurrentGraph } from "./gate-graph.js";
import { missingBase, type ResolvedWorktreeStorePaths } from "./graph-paths.js";
import { probe } from "./probe.js";
import { changedRanges, DEFAULT_TEST_GLOBS, evidencePath, fingerprint, writeJson, type Evidence } from "./proof-state.js";

/** Files per invocation, to stay below the platform's command-line limit. */
const FILES_PER_RUN = 200;

function testMatcher(proof: KolidProofConfig): (path: string) => boolean {
  const globs = (proof.testGlobs ?? DEFAULT_TEST_GLOBS).map(globToRegExp);
  return (path) => globs.some((g) => g.test(path));
}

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
  const isTest = testMatcher(proof);
  const tests = new Set(selectTestFiles(view, changedRanges(paths, changed), { read, isTest }));
  if (by === "file") for (const f of affectedFiles(view, changed)) if (isTest(f)) tests.add(f);
  return [...tests]
    .filter((f) => lstatSync(join(root, f), { throwIfNoEntry: false })?.isFile() === true)
    .sort();
}

const quote = (arg: string): string => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`);

export function expand(command: string, files: readonly string[]): string {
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

const DEFAULT_PROBES = 10;
const DEFAULT_PROBE_SECONDS = 120;

/** `--probe` or `--probe=20`; undefined when the arguments do not ask. */
export function probeCount(args: readonly string[]): number | undefined {
  const flag = args.find((a) => a === "--probe" || a.startsWith("--probe="));
  if (flag === undefined) return undefined;
  const count = Number(flag.slice("--probe=".length) || DEFAULT_PROBES);
  if (!Number.isInteger(count) || count < 1 || count > 200) throw new Error("--probe takes a number from 1 to 200");
  return count;
}

/** Prints what the tests did not notice, and returns it for the record. */
async function runProbe(view: UnifiedReadView, paths: ResolvedWorktreeStorePaths, proof: KolidProofConfig, changed: readonly string[], count: number): Promise<string[]> {
  const isTest = testMatcher(proof);
  const targets = changedRanges(paths, changed)
    .filter(({ path }) => !isTest(path) && lstatSync(join(paths.worktreeRoot, path), { throwIfNoEntry: false })?.isFile() === true)
    .map(({ path, ranges }) => ({ path, ranges, tests: selectTests(view, [path], proof, paths, "symbol") }));
  process.stdout.write("[kolid probe] making small mistakes in a copy of your changes, to see if the tests notice...\n");
  const report = await probe(targets, {
    root: paths.worktreeRoot,
    cacheRoot: paths.cacheRoot,
    count,
    budgetMs: (proof.probeSeconds ?? DEFAULT_PROBE_SECONDS) * 1000,
    command: (tests) => expand(proof.command, tests),
  });
  if (report.impossible !== undefined) process.stdout.write(`[kolid probe] skipped: ${report.impossible}.\n`);
  else process.stdout.write(`[kolid probe] ${report.tried} tried, ${report.tried - report.unnoticed.length} noticed, ${report.unnoticed.length} not.${report.outOfTime === true ? " Stopped at the time limit (proof.probeSeconds)." : ""}\n`);
  const unnoticed = report.unnoticed.map((m) => `${m.path}:${m.line} "${m.from}" ${m.to === "" ? "removed" : `changed to "${m.to}"`}`);
  for (const u of unnoticed) process.stdout.write(`  ${u}, and every test still passed\n`);
  for (const s of report.skipped) process.stdout.write(`  ${s.path}: not tried, ${s.why}\n`);
  return unnoticed;
}

export async function runVerifyCommand(cwd: string, options: { probe?: number | undefined } = {}): Promise<number> {
  return withCurrentGraph(cwd, async (view, paths) => {
    const proof = paths.config?.proof;
    if (proof === undefined) {
      process.stderr.write('kolid verify: set "proof.command" in kolid.json first, for example "pnpm vitest run {files}"\n');
      return 1;
    }
    const missing = missingBase(paths.worktreeRoot, paths.config);
    if (missing !== undefined) {
      process.stderr.write(`kolid verify: ${missing.why}. Fix: ${missing.fix}\n`);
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
    const probes = options.probe ?? proof.probes ?? 0;
    const unnoticed = exitCode === 0 && probes > 0 && before.changed.length > 0 ? await runProbe(view, paths, proof, before.changed, probes) : [];
    const evidence: Evidence = { stamp: before.stamp, command: proof.command, exitCode, files, at: new Date().toISOString(), ...(unnoticed.length > 0 ? { unnoticed } : {}) };
    writeJson(evidencePath(paths, "evidence"), evidence);
    process.stdout.write(`[kolid verify] ${exitCode === 0 ? "passed" : `failed (exit ${exitCode})`}; recorded for this exact code.\n`);
    return exitCode;
  });
}
