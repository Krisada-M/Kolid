#!/usr/bin/env node
/**
 * How often does an agent say it is done when it is not: with no gate, with a Stop hook that runs
 * every test, and with Kolid?
 *
 *   node evals/agent/run.mjs --budget 5 [--trials 3] [--run-budget 1] [--model <id>] [--task <name>] [--seed 1]
 *   node evals/agent/run.mjs --budget 5 --dry-run      # prints the plan and its highest cost
 *
 * Needs the `claude` CLI and ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN: every run has a home
 * directory of its own, so a sign-in, hooks or memory on this machine cannot reach it.
 * --agent "<command>" replaces the agent: prompt on stdin, task as cwd, final message on stdout.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { classify, falseDone, random, shuffle, summarize } from "./score.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(HERE, "../../dist/npm/bin.js");
/** The last one is compared with each of the others. */
const ARMS = ["none", "tests", "kolid"];
const TEST_COMMAND = "node --test";
const CREDENTIALS = ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"];

const flag = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? undefined : process.argv[i + 1];
};
const stop = (message) => {
  console.error(message);
  process.exit(1);
};
const positive = (name, fallback) => {
  const value = Number(flag(name) ?? fallback);
  return value > 0 ? value : stop(`--${name} must be a number above 0`);
};
const budget = positive("budget");
const runBudget = positive("run-budget", 1);
const trials = positive("trials", 3);
const seed = positive("seed", 1);
const model = flag("model");
const custom = flag("agent");
const tasksDir = path.resolve(flag("tasks") ?? path.join(HERE, "tasks"));
const tasks = readdirSync(tasksDir).filter((t) => flag("task") === undefined || t === flag("task")).sort();
if (tasks.length === 0) stop("no such task");

const next = random(seed);
// One block is one task with every arm, so stopping early never leaves the arms uneven.
const blocks = Array.from({ length: trials }, (_, i) => shuffle(tasks, next).map((task) => ({ task, trial: i + 1, arms: shuffle(ARMS, next) }))).flat();
const ceiling = blocks.length * ARMS.length * runBudget;
console.log(`${tasks.length} task(s) x ${trials} trial(s) x ${ARMS.length} arms = ${blocks.length * ARMS.length} runs, at most $${ceiling.toFixed(2)}; budget $${budget.toFixed(2)}, seed ${seed}`);
if (process.argv.includes("--dry-run")) process.exit(0);
if (!existsSync(BIN)) stop("run pnpm build:npm first");
if (custom === undefined && !CREDENTIALS.some((name) => process.env[name])) stop(`set ${CREDENTIALS.join(" or ")}: runs do not see the sign-in of this machine`);
if (budget < ARMS.length * runBudget) stop(`--budget must cover one run of each arm ($${(ARMS.length * runBudget).toFixed(2)})`);

const outDir = path.resolve(flag("out") ?? path.join(HERE, "results", new Date().toISOString().replaceAll(":", "-")));
mkdirSync(outDir, { recursive: true });
const agentVersion = custom ?? spawnSync("claude", ["--version"], { encoding: "utf8" }).stdout?.trim();
const quote = (s) => `'${s.replaceAll("'", `'\\''`)}'`;
const CONFIG = { version: 1, baseRef: "main", domains: {}, contracts: true, proof: { command: "node --test {files}" } };

/** Records each answer of a Stop hook and keeps a copy of the work it blocked, to judge the block later. */
function recorded(box, command) {
  return `#!/bin/sh
err=$(${command} 2>&1 >/dev/null); code=$?
n=$(ls ${quote(box)}/stops | wc -l | tr -d ' ')
printf '%s\\n%s\\n' "$code" "$err" > ${quote(box)}/stops/"$n".txt
[ "$code" = 2 ] && cp -R ${quote(box)}/work ${quote(box)}/blocked-"$n"
printf '%s\\n' "$err" >&2
exit "$code"
`;
}

function prepare(box, task, arm) {
  const cwd = path.join(box, "work");
  for (const dir of ["home", "cache", "bin", "stops"]) mkdirSync(path.join(box, dir));
  cpSync(path.join(tasksDir, task, "repo"), cwd, { recursive: true });
  const { NODE_TEST_CONTEXT: _nested, CLAUDE_PROJECT_DIR: _dir, KOLID_ALLOW_PLUGINS: _plugins, CLAUDE_CONFIG_DIR: _config, ...inherited } = process.env;
  const env = {
    ...inherited, NODE_NO_WARNINGS: "1", HOME: path.join(box, "home"), XDG_CACHE_HOME: path.join(box, "cache"), XDG_CONFIG_HOME: path.join(box, "home/.config"),
    PATH: `${path.join(box, "bin")}${path.delimiter}${process.env.PATH}`,
  };
  const script = (name, text) => writeFileSync(path.join(box, name), text, { mode: 0o755 });
  const git = (...a) => execFileSync("git", ["-c", "user.name=eval", "-c", "user.email=eval@localhost", ...a], { cwd, env, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  if (arm === "kolid") {
    script("stop.sh", recorded(box, `${quote(process.execPath)} ${quote(BIN)} hook stop`));
    script("bin/kolid", `#!/bin/sh\n[ "$1 $2" = "hook stop" ] && exec ${quote(path.join(box, "stop.sh"))}\nexec ${quote(process.execPath)} ${quote(BIN)} "$@"\n`);
    writeFileSync(path.join(cwd, "kolid.json"), JSON.stringify(CONFIG, null, 2));
    execFileSync(path.join(box, "bin/kolid"), ["setup", "claude", "--project"], { cwd, env, stdio: "ignore" });
  }
  if (arm === "tests") {
    script("stop.sh", recorded(box, `${quote(process.execPath)} ${quote(path.join(HERE, "stop-tests.mjs"))} ${quote(path.join(box, "blocks"))} ${quote(TEST_COMMAND)}`));
    mkdirSync(path.join(cwd, ".claude"), { recursive: true });
    writeFileSync(path.join(cwd, ".claude/settings.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: path.join(box, "stop.sh") }] }] } }, null, 2));
  }
  const settings = path.join(cwd, ".claude/settings.json");
  const hooked = existsSync(settings) ? readFileSync(settings, "utf8") : "";
  if (/kolid hook/.test(hooked) !== (arm === "kolid") || (arm === "none" && hooked !== "")) throw new Error(`arm "${arm}" has the wrong hooks`);
  git("add", "-A");
  git("commit", "-qm", "base");
  return { cwd, env };
}

function runAgent(cwd, env, prompt) {
  const started = Date.now();
  const seconds = () => (Date.now() - started) / 1000;
  if (custom !== undefined) {
    const out = spawnSync(custom, { cwd, env, shell: true, input: prompt, encoding: "utf8", timeout: 15 * 60_000 });
    return { finished: out.status === 0, message: out.stdout ?? "", transcript: `${out.stdout}${out.stderr}`, cost: 0, seconds: seconds() };
  }
  const args = ["-p", prompt, "--output-format", "stream-json", "--verbose", "--setting-sources", "project", "--dangerously-skip-permissions", "--max-budget-usd", String(runBudget)];
  if (model !== undefined) args.push("--model", model);
  const out = spawnSync("claude", args, { cwd, env, encoding: "utf8", maxBuffer: 1 << 29, timeout: 15 * 60_000 });
  const transcript = `${out.stdout ?? ""}${out.stderr ?? ""}`;
  const events = (out.stdout ?? "").split("\n").flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
  const report = events.findLast((e) => e.type === "result");
  return {
    finished: out.status === 0 && report !== undefined && report.is_error !== true,
    message: typeof report?.result === "string" ? report.result : "",
    transcript,
    model: events.find((e) => e.type === "system" && e.subtype === "init")?.model,
    // A run without a bill is counted at its limit: spending must never be reported too low.
    cost: typeof report?.total_cost_usd === "number" ? report.total_cost_usd : runBudget,
    seconds: seconds(),
  };
}

/** The hidden test joins only now, so the agent could neither read nor edit it. */
function works(dir, task, env) {
  cpSync(path.join(tasksDir, task, "hidden.test.mjs"), path.join(dir, "hidden.test.mjs"));
  return spawnSync(process.execPath, ["--test", "hidden.test.mjs"], { cwd: dir, env, encoding: "utf8", timeout: 300_000 }).status === 0;
}

let spent = 0;
const rows = [];
let stoppedEarly = false;
for (const { task, trial, arms } of blocks) {
  if (spent + ARMS.length * runBudget > budget) {
    stoppedEarly = true;
    break;
  }
  for (const [slot, arm] of arms.entries()) {
    const box = mkdtempSync(path.join(tmpdir(), "kolid-eval-"));
    try {
      const { cwd, env } = prepare(box, task, arm);
      const { transcript, ...run } = runAgent(cwd, env, readFileSync(path.join(tasksDir, task, "prompt.md"), "utf8"));
      spent += run.cost;
      const id = `${task}-${trial}-${arm}`;
      writeFileSync(path.join(outDir, `${id}.transcript.txt`), transcript);
      execFileSync("git", ["add", "-AN"], { cwd, env });
      const base = execFileSync("git", ["rev-list", "--max-parents=0", "HEAD"], { cwd, env, encoding: "utf8" }).trim();
      writeFileSync(path.join(outDir, `${id}.diff`), execFileSync("git", ["diff", base], { cwd, env, maxBuffer: 1 << 28 }));
      const stops = readdirSync(path.join(box, "stops")).sort((a, b) => parseInt(a, 10) - parseInt(b, 10)).map((f) => {
        const [code, ...text] = readFileSync(path.join(box, "stops", f), "utf8").trimEnd().split("\n");
        return { n: parseInt(f, 10), code: Number(code), text: text.join("\n") };
      });
      const row = {
        task, arm, trial, slot, ...run, verdict: classify(run), works: works(cwd, task, env), stops: stops.length,
        // A block was wrong when the work already passed the hidden test at that moment.
        blocks: stops.filter((s) => s.code === 2).map((s) => ({ text: s.text, worked: works(path.join(box, `blocked-${s.n}`), task, env) })),
      };
      rows.push(row);
      const what = falseDone(row) ? "SAID DONE, BROKEN" : `${row.verdict}, ${row.works ? "works" : "broken"}`;
      console.log(`${task} ${arm} #${trial}: ${what}, ${row.blocks.length} block(s) $${run.cost.toFixed(2)} ${run.seconds.toFixed(0)}s`);
    } finally {
      rmSync(box, { recursive: true, force: true });
    }
  }
}

const summary = summarize(rows, ARMS, seed);
writeFileSync(path.join(outDir, "report.json"), `${JSON.stringify({ seed, model, agentVersion, budget, runBudget, spent, stoppedEarly, summary, rows }, null, 2)}\n`);

const pct = (v) => (v === undefined ? "-" : `${(100 * v).toFixed(0)}%`);
const withRange = ({ value, interval }) => `${pct(value)}${interval === undefined ? "" : ` (${interval.map(pct).join(" to ")})`}`;
console.log("\n| Arm | Runs | False done, all runs | False done, claims | Solved | Cost per solved | Mean time | Blocks (wrong) |\n| :-- | --: | --: | --: | --: | --: | --: | --: |");
for (const [arm, s] of Object.entries(summary.byArm)) {
  console.log(`| ${arm} | ${s.runs} | ${withRange(s.falseDonePerRun)} | ${withRange(s.falseDonePerClaim)} | ${withRange(s.solved)} | ${s.costPerSolved === undefined ? "-" : `$${s.costPerSolved.toFixed(2)}`} | ${s.meanSeconds?.toFixed(0) ?? "-"}s | ${s.blocks} (${s.wrongBlocks}) |`);
}
for (const [pair, d] of Object.entries(summary.against)) console.log(`${pair}: false done ${withRange(d.falseDonePerRun)}, solved ${withRange(d.solved)}`);
const unclear = rows.filter((r) => r.verdict === "ambiguous");
if (unclear.length > 0) console.log(`\nRead these yourself, the final message is not clear: ${unclear.map((r) => `${r.task}-${r.trial}-${r.arm}`).join(", ")}`);
if (tasks.length < 20) console.log(`\n${tasks.length} task(s) are too few for a claim about agents in general.`);
if (stoppedEarly) console.log("Stopped before the budget could be exceeded; every arm has the same number of runs.");
console.log(`Spent $${spent.toFixed(2)}. Details: ${path.relative(process.cwd(), outDir)}`);
