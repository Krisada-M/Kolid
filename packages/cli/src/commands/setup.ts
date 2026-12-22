import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertNotSymlink,
  ConfigSafetyError,
  readSafeJsonObject,
  writeFileAtomic,
} from "@kolid/harness";

export type SetupTarget = "omp" | "agy";

export interface RunSetupOptions {
  targets: readonly SetupTarget[];
  project?: boolean | undefined;
  httpPort?: number | undefined;
  dryRun?: boolean | undefined;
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
    return target === "omp"
      ? { type: "http", url }
      : { serverUrl: url };
  }
  return target === "omp"
    ? { type: "stdio", command: "kolid", args: ["mcp"] }
    : { command: "kolid", args: ["mcp"] };
}

function mergeMcpConfig(
  existing: Record<string, unknown>,
  target: SetupTarget,
  mcpConfigPath: string,
  httpPort?: number | undefined,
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
  servers["kolid"] = buildMcpEntry(target, httpPort);
  result["mcpServers"] = servers;
  return result;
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
  if (targetArg === undefined || positional.length > 1) {
    return {
      error: "Usage: kolid setup <omp|agy|all> [--project] [--http <port>] [--dry-run]",
    };
  }

  let targets: SetupTarget[];
  if (targetArg === "omp") {
    targets = ["omp"];
  } else if (targetArg === "agy") {
    targets = ["agy"];
  } else if (targetArg === "all") {
    targets = ["omp", "agy"];
  } else {
    return {
      error: `kolid setup: unknown target "${targetArg}". Expected: omp, agy, all`,
    };
  }

  return { options: { targets, project, httpPort, dryRun } };
}

export function runSetupCommand(
  args: readonly string[],
  cwd: string = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
): number {
  const parsed = parseSetupArgs(args);
  if (parsed.options === undefined) {
    process.stderr.write(`${parsed.error ?? "Invalid setup arguments"}\n`);
    return 1;
  }

  const opts = parsed.options;
  const project = opts.project === true;
  const dryRun = opts.dryRun === true;
  const homeDir = env["HOME"] && env["HOME"].trim().length > 0 ? env["HOME"].trim() : os.homedir();

  try {
    const sourceSkillsDir = resolvePackagedDir("skills", "SKILL.md");

    // Phase 1: Validate every target config & destination path BEFORE writing a single byte.
    const plans: Array<{
      target: SetupTarget;
      skillsRoot: string;
      mcpConfigPath: string;
      nextContent: string;
    }> = [];

    for (const target of opts.targets) {
      const { skillsRoot, mcpConfigPath } = getTargetPaths(target, cwd, homeDir, project);
      validateSkillDestination(skillsRoot, sourceSkillsDir);
      const existing = readSafeJsonObject(mcpConfigPath);
      const merged = mergeMcpConfig(
        existing.exists ? existing.data : {},
        target,
        mcpConfigPath,
        opts.httpPort,
      );
      plans.push({
        target,
        skillsRoot,
        mcpConfigPath,
        nextContent: `${JSON.stringify(merged, null, 2)}\n`,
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
            `  mcp    -> ${plan.mcpConfigPath}\n`,
        );
        continue;
      }

      const count = installSkills(sourceSkillsDir, plan.skillsRoot);
      writeFileAtomic(plan.mcpConfigPath, plan.nextContent);
      process.stdout.write(
        `kolid setup ${plan.target}: installed ${count} skills -> ${plan.skillsRoot}, registered MCP (${mode}) -> ${plan.mcpConfigPath}\n`,
      );
    }

    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`kolid setup: aborted: ${message}\n`);
    return 1;
  }
}
