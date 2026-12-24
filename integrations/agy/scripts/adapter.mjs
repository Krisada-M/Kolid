import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

function inside(root, path) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

function absoluteDirectory(path) {
  if (typeof path !== "string" || !isAbsolute(path)) return undefined;
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function repository(cwd) {
  const git = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", timeout: 500 });
  if (git.status !== 0) return undefined;
  const root = absoluteDirectory(git.stdout.replace(/\r?\n$/, ""));
  if (!root || !inside(root, cwd)) return undefined;
  return lstatSync(join(root, "kolid.json"), { throwIfNoEntry: false })?.isFile() ? root : undefined;
}

function statusLine(run) {
  const result = run(["status", "--coverage", "--json"], undefined, 1200);
  if (result.status !== 0) return "kolid · STATUS UNAVAILABLE";
  const { outdated, coverage, worktreeSync } = JSON.parse(result.stdout);
  const pct = coverage?.supportedCoveragePct;
  if (typeof pct !== "number" || coverage.totalIndexedFiles === 0) return "kolid · IDLE";
  const sync = worktreeSync?.state === "drift-detected"
    ? `${worktreeSync.dirtyCount} DRIFT`
    : worktreeSync?.state === "in-sync" ? "SYNCED" : "SYNC UNKNOWN";
  return `kolid · ${pct}% COVERED · ${outdated ? `STALE INDEX · ${sync}` : sync}`;
}

function globalStyleMode() {
  const configHome = process.env.XDG_CONFIG_HOME?.trim();
  const envHome = process.env.HOME?.trim();
  const path = configHome && isAbsolute(configHome)
    ? join(configHome, "kolid", "style.json")
    : join(envHome && isAbsolute(envHome) ? envHome : homedir(), ".config", "kolid", "style.json");
  try {
    const dir = lstatSync(dirname(path), { throwIfNoEntry: false });
    if (dir && !dir.isDirectory()) return undefined;
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return undefined;
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return ["strict", "warn", "off"].includes(parsed.mode) ? parsed.mode : undefined;
  } catch {
    return undefined;
  }
}

function styleResult(run, state, cwd, root) {
  const mode = globalStyleMode();
  if (mode === "off" || mode === "warn") return;
  const tool = state.toolCall;
  const path = tool?.args?.Path;
  if (state.error || typeof state.result !== "string" ||
      !["edit_file", "write_file"].includes(tool?.name) || typeof path !== "string") return;
  const edited = realpathSync(resolve(cwd, path));
  if (!inside(root, edited)) return;
  const file = relative(root, edited).split(sep).join("/");
  // Preserve baseline findings that a later edit or undo could restore.
  const result = run(["style", "check", "--fail-on", "warning"]);
  if (result.status !== 1) return;
  const rules = new Set();
  for (const [, rule, at] of result.stderr.matchAll(/^NEW \[\w+\] kolid-style\/(\S+) at (.+?) \([^()\s]+\): /gm)) {
    if (at === file || at.replace(/:\d+$/, "") === file) rules.add(rule);
  }
  if (!rules.size) return;
  return { overwriteResult: `${state.result}\n[kolid-style] ${JSON.stringify(file)}: ${[...rules].join(", ")}.` };
}

function stopResult(run, state, root) {
  if (state.fullyIdle !== true || state.continuationActive || state.executionNum !== 0 ||
      !["NO_TOOL_CALL", "TERMINAL_STEP_TYPE"].includes(state.terminationReason)) return;
  const result = run(["hook", "stop"], JSON.stringify({ cwd: root }), 8000);
  if (result.status !== 0) return {
    decision: "continue",
    reason: "Kolid could not pass the Stop gate. Run `kolid check --ratchet` and, if proof is configured, `kolid verify` before finishing.",
  };
}

function render(mode, state) {
  const cwd = absoluteDirectory(mode === "status" ? state.workspace?.project_dir ?? state.cwd : state.cwd);
  if (!cwd) return;
  const root = repository(cwd);
  if (!root) return;
  if (mode !== "status" && (!Array.isArray(state.workspacePaths) || !state.workspacePaths.some((path) => {
    const workspace = absoluteDirectory(path);
    return workspace && inside(root, workspace) && inside(workspace, cwd);
  }))) return;

  // Hooks check repo policy but must not run repo-supplied checker commands.
  const run = (args, input, timeout = 4000) => spawnSync("kolid", args, {
    cwd: root, encoding: "utf8", input, timeout, maxBuffer: 1024 * 1024,
    env: { ...process.env, CLAUDE_PROJECT_DIR: root, KOLID_ALLOW_PLUGINS: "0", NO_COLOR: "1" },
  });
  if (mode === "status") return statusLine(run);
  if (mode === "style") return styleResult(run, state, cwd, root);
  if (mode === "stop") return stopResult(run, state, root);
}

const mode = process.argv[2];
let result;
try {
  result = render(mode, JSON.parse(readFileSync(0, "utf8")));
} catch {
  // The host can invoke the adapter with no workspace or after a file disappears.
}
if (mode === "status") process.stdout.write(result ? `${result}\n` : "");
else process.stdout.write(`${JSON.stringify(result ?? (mode === "stop" ? { decision: "allow" } : {}))}\n`);
