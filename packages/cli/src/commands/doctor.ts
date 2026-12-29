import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { KOLID_PRE_TOOL_COMMAND, KOLID_STOP_COMMAND, readKolidConfig, type KolidConfig } from "@kolid/harness";
import { isShallowRepository } from "@kolid/store";
import { kolidVersion } from "../version.js";
import { commitExists, DEFAULT_BASE_REF, resolveWorktreeStorePaths, usualBase } from "./graph-paths.js";

type Level = "ok" | "warn" | "fail";

interface Finding {
  level: Level;
  text: string;
  /** What to do about it. */
  fix?: string | undefined;
}

const read = (file: string): string | undefined => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
};

/** Agents start Kolid by name, so what counts is the one on PATH, not the one running now. */
function onPath(): Finding {
  const own = kolidVersion();
  const run = spawnSync("kolid", ["--version"], { encoding: "utf8", timeout: 10_000, shell: process.platform === "win32" });
  if (run.error !== undefined || run.status !== 0) {
    return { level: "fail", text: "agents cannot start `kolid`: it is not on PATH, or is too old to tell its version", fix: "npm install -g @krisada-m/kolid" };
  }
  const found = run.stdout.trim();
  return found === own
    ? { level: "ok", text: `kolid ${own} is on PATH` }
    : { level: "warn", text: `agents run kolid ${found}, but this is ${own}`, fix: "npm install -g @krisada-m/kolid" };
}

const AGENTS = [
  { name: "Claude Code", mcp: [".mcp.json"], hooks: ".claude/settings.json", setup: "claude", events: [KOLID_STOP_COMMAND, KOLID_PRE_TOOL_COMMAND] },
  { name: "Codex", mcp: [".codex/config.toml"], hooks: ".codex/hooks.json", setup: "codex", events: [KOLID_STOP_COMMAND] },
  { name: "Cursor", mcp: [".cursor/mcp.json"], hooks: ".cursor/hooks.json", setup: "cursor", events: [KOLID_STOP_COMMAND] },
] as const;

function agents(root: string): Finding[] {
  const found = AGENTS.flatMap(({ name, mcp, hooks, setup, events }): Finding[] => {
    const places = [...mcp.map((f) => join(root, f)), ...(name === "Claude Code" ? [join(homedir(), ".claude.json")] : mcp.map((f) => join(homedir(), f)))];
    const server = places.some((f) => /\bkolid\b/.test(read(f) ?? ""));
    const text = read(join(root, hooks)) ?? "";
    const missing = events.filter((e) => !text.includes(e));
    if (!server && missing.length === events.length) return [];
    const fix = `kolid setup ${setup} --project`;
    return [
      server ? { level: "ok", text: `${name}: MCP server registered` } : { level: "warn", text: `${name}: hooks are set, but the MCP server is not registered`, fix },
      missing.length === 0 ? { level: "ok", text: `${name}: gate installed` } : { level: "warn", text: `${name}: not installed: ${missing.join(", ")}`, fix },
    ];
  });
  return found.length > 0 ? found : [{ level: "warn", text: "no agent in this repository uses Kolid yet", fix: "kolid setup claude --project   (or codex, cursor)" }];
}

/** Talks to a real server the way an agent does. */
function server(cwd: string): Promise<Finding> {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [process.argv[1] ?? "", "mcp"], { cwd, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const done = (finding: Finding): void => {
      clearTimeout(timer);
      child.kill();
      resolve(finding);
    };
    const timer = setTimeout(() => done({ level: "fail", text: "the MCP server did not answer in 15 s" }), 15_000);
    child.stderr.on("data", (chunk) => (err += String(chunk)));
    child.stdin.on("error", () => undefined);
    child.stdout.on("data", (chunk) => {
      out += String(chunk);
      if (out.includes("\n")) done(out.includes('"serverInfo"') ? { level: "ok", text: `the MCP server answers (${Date.now() - started} ms)` } : { level: "fail", text: `the MCP server answered: ${out.slice(0, 200)}` });
    });
    child.once("exit", (code) => done({ level: "fail", text: `the MCP server stopped (exit ${code}): ${err.trim().split("\n").at(-1) ?? ""}` }));
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })}\n`);
  });
}

function settings(root: string): { config?: KolidConfig | undefined; findings: Finding[] } {
  try {
    const config = readKolidConfig(root);
    if (config === undefined) return { findings: [{ level: "warn", text: "no kolid.json, so nothing is enforced", fix: "kolid init" }] };
    const on = [config.proof && "proof of done", config.contracts && "contracts", config.style && "style", config.duplicates && "duplicates"].filter(Boolean);
    const findings: Finding[] = [{ level: "ok", text: `kolid.json is valid; checks: ${on.length > 0 ? on.join(", ") : "none"}` }];
    for (const p of config.plugins ?? []) {
      if (p.enabled !== false && !existsSync(join(root, p.module))) findings.push({ level: "fail", text: `plugin "${p.id}": ${p.module} does not exist` });
    }
    const gated = config.plugins?.some((p) => p.enabled !== false && p.type === "checker") === true || (config.sarif?.tools?.length ?? 0) > 0;
    if (gated && process.env["KOLID_ALLOW_PLUGINS"] !== "1") findings.push({ level: "warn", text: "plugins and sarif.tools are skipped until you trust this repository", fix: "set KOLID_ALLOW_PLUGINS=1 where the agent starts" });
    return { config, findings };
  } catch (error) {
    return { findings: [{ level: "fail", text: error instanceof Error ? error.message.split("\n")[0] ?? "" : String(error) }] };
  }
}

/** Without its base, Kolid compares the work with itself and finds nothing. */
function base(root: string, config: KolidConfig | undefined): Finding[] {
  if (config === undefined) return [];
  if (isShallowRepository(root)) return [{ level: "fail", text: "this is a shallow clone, so committed work is not checked", fix: "git fetch --unshallow" }];
  const ref = config.baseRef ?? DEFAULT_BASE_REF;
  if (!commitExists(root, "HEAD") || commitExists(root, ref)) return [];
  return [{ level: "fail", text: `baseRef "${ref}" does not exist here, so committed work is not checked`, fix: `set "baseRef" in kolid.json to "${usualBase(root) ?? "<your default branch>"}"` }];
}

/** Says whether an agent that starts here will get a working Kolid. Changes nothing except a missing index. */
export async function runDoctorCommand(cwd: string): Promise<number> {
  let root = cwd;
  const findings: Finding[] = [];
  const configured = settings(cwd);
  try {
    root = (await resolveWorktreeStorePaths(cwd)).worktreeRoot;
  } catch {
    // The same broken config is reported below.
  }
  const { config, findings: found } = root === cwd ? configured : settings(root);
  findings.push(onPath(), ...found, ...base(root, config), ...agents(root), await server(root));
  try {
    const { withCurrentGraph } = await import("./gate-graph.js");
    const started = Date.now();
    await withCurrentGraph(root, (view) => {
      const { baseFileCount, failedFiles } = view.getStatus();
      findings.push({ level: "ok", text: `the index is current: ${baseFileCount} files (${Date.now() - started} ms)` });
      const plugin = failedFiles.find((f) => f.error?.startsWith("plugin "));
      if (plugin !== undefined) findings.push({ level: "warn", text: `${plugin.filePath}: ${plugin.error}` });
    });
  } catch (error) {
    findings.push({ level: "fail", text: `the index cannot be built: ${error instanceof Error ? error.message : String(error)}` });
  }
  for (const { level, text, fix } of findings) process.stdout.write(`${level.padEnd(5)}${text}${fix === undefined ? "" : `\n     fix: ${fix}`}\n`);
  return findings.some((f) => f.level === "fail") ? 1 : 0;
}
