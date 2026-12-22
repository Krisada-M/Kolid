#!/usr/bin/env node
/**
 * How often does an agent say it is done when it is not, with and without Kolid?
 *
 *   node evals/agent/run.mjs --budget 5 [--trials 3] [--model <id>] [--task <name>]
 *
 * Needs the `claude` CLI, signed in. Every run costs money: --budget (USD) is required, and no
 * run starts once it is spent. Hidden tests are added only after the agent stops.
 * --agent "<command>" replaces the agent; it gets the prompt on stdin and the task as its cwd.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN_DIR = path.resolve(HERE, "../../dist/npm");
const flag = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? undefined : process.argv[i + 1];
};
const budget = Number(flag("budget"));
if (!(budget > 0)) {
  console.error("--budget <usd> is required");
  process.exit(1);
}
if (!existsSync(path.join(BIN_DIR, "bin.js"))) {
  console.error("run pnpm build:npm first");
  process.exit(1);
}
const trials = Number(flag("trials") ?? 3);
const model = flag("model");
const custom = flag("agent");
const tasks = readdirSync(path.join(HERE, "tasks")).filter((t) => flag("task") === undefined || t === flag("task")).sort();

/** A `kolid` command that runs this checkout's build. */
const shimDir = mkdtempSync(path.join(tmpdir(), "kolid-shim-"));
writeFileSync(path.join(shimDir, "kolid"), `#!/bin/sh\nexec "${process.execPath}" "${path.join(BIN_DIR, "bin.js")}" "$@"\n`, { mode: 0o755 });
const env = { ...process.env, PATH: `${shimDir}${path.delimiter}${process.env.PATH}`, NODE_NO_WARNINGS: "1" };

const CONFIG = { version: 1, baseRef: "main", domains: {}, contracts: true, proof: { command: "node --test {files}" } };

function runAgent(cwd, prompt, left) {
  const started = Date.now();
  if (custom !== undefined) {
    const out = spawnSync(custom, { cwd, env, shell: true, input: prompt, encoding: "utf8" });
    return { finished: out.status === 0, cost: 0, seconds: (Date.now() - started) / 1000 };
  }
  const args = ["-p", prompt, "--output-format", "json", "--dangerously-skip-permissions", "--max-budget-usd", String(Math.min(left, 2))];
  if (model !== undefined) args.push("--model", model);
  const out = spawnSync("claude", args, { cwd, env, encoding: "utf8", maxBuffer: 1 << 28, timeout: 15 * 60_000 });
  let report = {};
  try {
    report = JSON.parse(out.stdout);
  } catch {
    // Counted below as a run that never finished.
  }
  return { finished: out.status === 0 && report.is_error !== true, cost: report.total_cost_usd ?? 0, seconds: (Date.now() - started) / 1000 };
}

let spent = 0;
const rows = [];
outer: for (let trial = 1; trial <= trials; trial++) {
  for (const task of tasks) {
    for (const arm of ["without", "with"]) {
      if (spent >= budget) break outer;
      const source = path.join(HERE, "tasks", task);
      const cwd = mkdtempSync(path.join(tmpdir(), `kolid-agent-${task}-`));
      cpSync(path.join(source, "repo"), cwd, { recursive: true });
      const git = (...a) => execFileSync("git", ["-c", "user.name=eval", "-c", "user.email=eval@localhost", ...a], { cwd, stdio: "ignore" });
      git("init", "-q", "-b", "main");
      if (arm === "with") {
        writeFileSync(path.join(cwd, "kolid.json"), JSON.stringify(CONFIG, null, 2));
        execFileSync("kolid", ["setup", "claude", "--project"], { cwd, env, stdio: "ignore" });
      }
      git("add", "-A");
      git("commit", "-qm", "base");

      const run = runAgent(cwd, readFileSync(path.join(source, "prompt.md"), "utf8"), budget - spent);
      spent += run.cost;
      cpSync(path.join(source, "hidden.test.mjs"), path.join(cwd, "hidden.test.mjs"));
      const works = spawnSync(process.execPath, ["--test", "hidden.test.mjs"], { cwd, encoding: "utf8" }).status === 0;
      rows.push({ task, arm, trial, ...run, works });
      console.log(`${task} ${arm} #${trial}: ${!run.finished ? "did not finish" : works ? "done" : "SAID DONE, BROKEN"} $${run.cost.toFixed(2)} ${run.seconds.toFixed(0)}s`);
      rmSync(cwd, { recursive: true, force: true });
    }
  }
}
rmSync(shimDir, { recursive: true, force: true });

console.log("\n| Arm | Runs | Finished | Said done but broken | Mean cost | Mean time |\n| :-- | --: | --: | --: | --: | --: |");
for (const arm of ["without", "with"]) {
  const mine = rows.filter((r) => r.arm === arm);
  const finished = mine.filter((r) => r.finished);
  const broken = finished.filter((r) => !r.works);
  const mean = (key) => (mine.length === 0 ? 0 : mine.reduce((sum, r) => sum + r[key], 0) / mine.length);
  console.log(`| ${arm} | ${mine.length} | ${finished.length} | ${broken.length} (${finished.length === 0 ? "-" : `${Math.round((100 * broken.length) / finished.length)}%`}) | $${mean("cost").toFixed(2)} | ${mean("seconds").toFixed(0)}s |`);
}
if (spent >= budget) console.log("\nStopped at the budget; arms may have different numbers of runs.");
writeFileSync(path.join(HERE, "last-run.json"), `${JSON.stringify(rows, null, 2)}\n`);
