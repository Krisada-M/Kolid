import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertNotSymlink,
  ConfigSafetyError,
  hasMergeConflictMarkers,
  KOLID_STOP_COMMAND,
  mergeClaudeSettings,
  readSafeJsonObject,
  writeFileAtomic,
} from "@kolid/harness";

export type SetupTarget = "omp" | "agy" | "claude" | "codex" | "cursor";
const TARGETS: readonly SetupTarget[] = ["claude", "codex", "cursor", "omp", "agy"];

export interface RunSetupOptions {
  targets: readonly SetupTarget[];
  project?: boolean | undefined;
  httpPort?: number | undefined;
  dryRun?: boolean | undefined;
  /** Leave a `kolid` server that is already registered as the person set it. */
  keepServer?: boolean | undefined;
}

export const KOLID_SKILLS = [
  "kolid",
  "kolid-slice",
  "kolid-build",
  "kolid-review",
  "kolid-qa",
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Walk upward from this module's directory to locate a bundled top-level directory.
 * Works identically from `packages/cli/dist/commands/setup.js` and from
 * `dist/npm/chunks/setup-*.js` inside the esbuild bundle.
 */
export function resolvePackagedDir(name: "skills" | "extensions", marker: string): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    const candidate = path.join(dir, name);
    if (fs.existsSync(path.join(candidate, "kolid", marker))) {
      return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new ConfigSafetyError(`Bundled Kolid ${name} directory could not be located.`);
}

export function getTargetPaths(
  target: SetupTarget,
  cwd: string,
  homeDir: string,
  project: boolean,
): { skillsRoot: string; mcpConfigPath: string } {
  const root = project ? cwd : homeDir;
  if (target === "claude") return { skillsRoot: path.join(root, ".claude", "skills"), mcpConfigPath: path.join(cwd, ".mcp.json") };
  if (target === "codex") return { skillsRoot: path.join(root, ".agents", "skills"), mcpConfigPath: path.join(root, ".codex", "config.toml") };
  if (target === "cursor") return { skillsRoot: path.join(root, ".cursor", "skills"), mcpConfigPath: path.join(root, ".cursor", "mcp.json") };
  if (target === "omp") {
    return project
      ? {
          skillsRoot: path.join(cwd, ".omp", "skills"),
          mcpConfigPath: path.join(cwd, ".mcp.json"),
        }
      : {
          skillsRoot: path.join(homeDir, ".omp", "agent", "skills"),
          mcpConfigPath: path.join(homeDir, ".omp", "agent", "mcp.json"),
        };
  }
  return project
    ? {
        skillsRoot: path.join(cwd, ".agents", "skills"),
        mcpConfigPath: path.join(cwd, ".agents", "mcp_config.json"),
      }
    : {
        skillsRoot: path.join(homeDir, ".gemini", "config", "skills"),
        mcpConfigPath: path.join(homeDir, ".gemini", "config", "mcp_config.json"),
      };
}

export function buildMcpEntry(target: SetupTarget, httpPort?: number | undefined): Record<string, unknown> {
  if (httpPort !== undefined) {
    const url = `http://127.0.0.1:${httpPort}/mcp`;
    if (target === "cursor") return { url };
    return target === "omp" || target === "claude"
      ? { type: "http", url }
      : { serverUrl: url };
  }
  return target === "omp" || target === "claude"
    ? { type: "stdio", command: "kolid", args: ["mcp"] }
    : { command: "kolid", args: ["mcp"] };
}

function mergeMcpConfig(
  existing: Record<string, unknown>,
  target: SetupTarget,
  mcpConfigPath: string,
  { httpPort, keepServer }: Pick<RunSetupOptions, "httpPort" | "keepServer">,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...existing };
  let servers: Record<string, unknown>;
  if (result["mcpServers"] === undefined) {
    servers = {};
  } else if (isPlainObject(result["mcpServers"])) {
    servers = { ...result["mcpServers"] };
  } else {
    throw new ConfigSafetyError(
      `Expected "mcpServers" in ${mcpConfigPath} to be a JSON object`,
    );
  }
  if (keepServer !== true || servers["kolid"] === undefined) servers["kolid"] = buildMcpEntry(target, httpPort);
  result["mcpServers"] = servers;
  return result;
}

/** Appends the server table. An existing one is the user's, so it stays as it is. */
function mergeCodexToml(file: string, httpPort?: number | undefined): string {
  const stat = assertNotSymlink(file);
  const current = stat === null ? "" : fs.readFileSync(file, "utf8");
  if (hasMergeConflictMarkers(current)) throw new ConfigSafetyError(`Merge conflict markers detected in ${file}; aborting without changes.`);
  if (/^\s*\[\s*mcp_servers\s*\.\s*("kolid"|'kolid'|kolid)\s*\]/m.test(current)) return current;
  // Tables may only follow an inline or dotted definition of the same key if it does not exist yet.
  if (/^\s*mcp_servers\s*(=|\.\s*kolid\b)/m.test(current)) {
    throw new ConfigSafetyError(`${file} defines mcp_servers inline; add kolid there by hand: { command = "kolid", args = ["mcp"] }`);
  }
  const entry =
    httpPort === undefined ? 'command = "kolid"\nargs = ["mcp"]\n' : `url = "http://127.0.0.1:${httpPort}/mcp"\n`;
  const gap = current === "" ? "" : current.endsWith("\n") ? "\n" : "\n\n";
  return `${current}${gap}[mcp_servers.kolid]\n${entry}`;
}

/**
 * The Stop hook for agents that keep hooks in their own file. Project scope only: a user-wide hook
 * would run in repositories that never chose Kolid.
 */
function stopHookPlan(target: SetupTarget, cwd: string): { path: string; content: string } | undefined {
  const file = path.join(cwd, target === "claude" ? ".claude/settings.json" : target === "codex" ? ".codex/hooks.json" : ".cursor/hooks.json");
  if (target !== "claude" && target !== "codex" && target !== "cursor") return undefined;
  const existing = readSafeJsonObject(file);
  const data = existing.exists ? existing.data : {};
  if (target === "claude") return { path: file, content: `${JSON.stringify(mergeClaudeSettings(data, cwd), null, 2)}\n` };

  const event = target === "codex" ? "Stop" : "stop";
  const command = target === "codex" ? KOLID_STOP_COMMAND : `${KOLID_STOP_COMMAND} --format cursor`;
  const hooks = data["hooks"] ?? {};
  if (!isPlainObject(hooks)) throw new ConfigSafetyError(`Expected "hooks" in ${file} to be a JSON object`);
  const entries = hooks[event] ?? [];
  if (!Array.isArray(entries)) throw new ConfigSafetyError(`Expected "hooks.${event}" in ${file} to be an array`);
  if (JSON.stringify(entries).includes(KOLID_STOP_COMMAND)) return { path: file, content: `${JSON.stringify(data, null, 2)}\n` };
  const entry = target === "codex" ? { hooks: [{ type: "command", command }] } : { command };
  return {
    path: file,
    content: `${JSON.stringify({ ...(target === "cursor" ? { version: 1 } : {}), ...data, hooks: { ...hooks, [event]: [...entries, entry] } }, null, 2)}\n`,
  };
}

function isBundledSkillLink(destDir: string, source: string): boolean {
  return fs.lstatSync(destDir, { throwIfNoEntry: false })?.isSymbolicLink() === true
    && path.resolve(path.dirname(destDir), fs.readlinkSync(destDir)) === source;
}

function validateSkillDestination(skillsRoot: string, sourceSkillsDir: string): void {
  assertNotSymlink(skillsRoot);
  for (const name of KOLID_SKILLS) {
    const destDir = path.join(skillsRoot, name);
    if (isBundledSkillLink(destDir, path.join(sourceSkillsDir, name))) continue;
    assertNotSymlink(destDir);
    assertNotSymlink(path.join(destDir, "SKILL.md"));
  }
}

function installSkills(sourceSkillsDir: string, skillsRoot: string): number {
  fs.mkdirSync(skillsRoot, { recursive: true });
  let installed = 0;
  for (const name of KOLID_SKILLS) {
    const source = path.join(sourceSkillsDir, name);
    const destDir = path.join(skillsRoot, name);
    if (isBundledSkillLink(destDir, source)) {
      installed++;
      continue;
    }
    assertNotSymlink(destDir);
    const srcFile = path.join(source, "SKILL.md");
    if (!fs.existsSync(srcFile)) {
      throw new ConfigSafetyError(`Missing bundled skill file: ${srcFile}`);
    }
    const content = fs.readFileSync(srcFile, "utf8");
    const destFile = path.join(destDir, "SKILL.md");
    writeFileAtomic(destFile, content);
    installed++;
  }
  return installed;
}

export function parseSetupArgs(args: readonly string[]): {
  options?: RunSetupOptions | undefined;
  error?: string | undefined;
} {
  const positional: string[] = [];
  let project = false;
  let dryRun = false;
  let httpPort: number | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === "--project") {
      project = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--http") {
      const next = args[i + 1];
      if (next === undefined) {
        return { error: "kolid setup: --http requires a port (1-65535)" };
      }
      const parsed = Number(next);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        return { error: `kolid setup: invalid --http port "${next}" (expected 1-65535)` };
      }
      httpPort = parsed;
      i++;
    } else if (arg.startsWith("-")) {
      return { error: `kolid setup: unknown flag "${arg}"` };
    } else {
      positional.push(arg);
    }
  }

  const targetArg = positional[0];
  if (targetArg === undefined) return { options: { targets: [], project, httpPort, dryRun } };
  if (positional.length > 1) {
    return {
      error: "Usage: kolid setup [claude|codex|cursor|omp|agy|all] [--project] [--http <port>] [--dry-run]",
    };
  }

  let targets: SetupTarget[];
  const single = TARGETS.find((t) => t === targetArg);
  if (single !== undefined) {
    targets = [single];
  } else if (targetArg === "all") {
    // The two it has always meant; the others also change hooks, so they are named one by one.
    targets = ["omp", "agy"];
  } else {
    return {
      error: `kolid setup: unknown target "${targetArg}". Expected: ${TARGETS.join(", ")}, all`,
    };
  }

  if (targets.includes("claude") && !project) {
    return { error: "kolid setup claude: use --project, or register it for your user with: claude mcp add --scope user kolid -- kolid mcp" };
  }

  return { options: { targets, project, httpPort, dryRun } };
}

export const homeOf = (env: NodeJS.ProcessEnv): string => env["HOME"]?.trim() || os.homedir();

/** Without a target, sets up the whole repository. */
export async function runSetupCommand(
  args: readonly string[],
  cwd: string = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const parsed = parseSetupArgs(args);
  if (parsed.options === undefined) {
    process.stderr.write(`${parsed.error ?? "Invalid setup arguments"}\n`);
    return 1;
  }

  if (parsed.options.targets.length > 0) return installAgents(parsed.options, cwd, env);
  const { runGuidedSetup } = await import("./guided-setup.js");
  return runGuidedSetup(parsed.options, cwd, env);
}

/** Checks every file of every target before it writes the first one. */
export function installAgents(opts: RunSetupOptions, cwd: string, env: NodeJS.ProcessEnv): number {
  const project = opts.project === true;
  const dryRun = opts.dryRun === true;
  const homeDir = homeOf(env);

  try {
    const sourceSkillsDir = resolvePackagedDir("skills", "SKILL.md");

    // Phase 1: Validate every target config & destination path BEFORE writing a single byte.
    const plans: Array<{
      target: SetupTarget;
      skillsRoot: string;
      mcpConfigPath: string;
      nextContent: string;
      hook: { path: string; content: string } | undefined;
    }> = [];

    for (const target of opts.targets) {
      const { skillsRoot, mcpConfigPath } = getTargetPaths(target, cwd, homeDir, project);
      validateSkillDestination(skillsRoot, sourceSkillsDir);
      let nextContent: string;
      if (target === "codex") {
        nextContent = mergeCodexToml(mcpConfigPath, opts.httpPort);
      } else {
        const existing = readSafeJsonObject(mcpConfigPath);
        const merged = mergeMcpConfig(existing.exists ? existing.data : {}, target, mcpConfigPath, opts);
        nextContent = `${JSON.stringify(merged, null, 2)}\n`;
      }
      plans.push({
        target,
        skillsRoot,
        mcpConfigPath,
        nextContent,
        hook: project ? stopHookPlan(target, cwd) : undefined,
      });
    }

    // Phase 2: Report or apply atomically.
    const mode = opts.httpPort !== undefined ? `http:${opts.httpPort}` : "stdio";
    const scope = project ? "project" : "global";

    for (const plan of plans) {
      if (dryRun) {
        process.stdout.write(
          `[dry-run] kolid setup ${plan.target} (${scope}, ${mode}):\n` +
            `  skills -> ${plan.skillsRoot} (${KOLID_SKILLS.length} skills)\n` +
            `  mcp    -> ${plan.mcpConfigPath}\n` +
            (plan.hook === undefined ? "" : `  hook   -> ${plan.hook.path}\n`),
        );
        continue;
      }

      const count = installSkills(sourceSkillsDir, plan.skillsRoot);
      writeFileAtomic(plan.mcpConfigPath, plan.nextContent);
      if (plan.hook !== undefined) writeFileAtomic(plan.hook.path, plan.hook.content);
      process.stdout.write(
        `kolid setup ${plan.target}: installed ${count} skills -> ${plan.skillsRoot}, registered MCP (${mode}) -> ${plan.mcpConfigPath}\n`,
      );
      if (plan.hook !== undefined) process.stdout.write(`  Stop hook -> ${plan.hook.path}${plan.target === "codex" ? " (open /hooks in Codex to trust it)" : ""}\n`);
      else if (["claude", "codex", "cursor"].includes(plan.target)) {
        process.stdout.write("  Stop hook not installed: run this again with --project in each repository that should use the gate.\n");
      }
    }

    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`kolid setup: aborted: ${message}\n`);
    return 1;
  }
}
