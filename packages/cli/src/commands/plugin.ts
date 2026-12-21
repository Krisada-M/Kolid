import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertNotSymlink,
  ConfigSafetyError,
  readKolidConfig,
  readSafeJsonObject,
  writeFileAtomic,
} from "@kolid/harness";
import { buildMcpEntry, getTargetPaths, KOLID_SKILLS, resolvePackagedSkillsDir, type SetupTarget } from "./setup.js";

type Scope = "global" | "project";

type TargetPlan = {
  target: SetupTarget;
  skillsRoot: string;
  mcpConfigPath: string;
  skills: { dest: string; source: string; previous: string | null }[];
  original: string | undefined;
  digest: string | undefined;
  nextContent: string | undefined;
  mcpKept: boolean;
};

export function resolveBundledSkillsDir(): string {
  return resolvePackagedSkillsDir();
}

function targetPaths(target: SetupTarget, cwd: string, scope: Scope) {
  return getTargetPaths(target, cwd, process.env["HOME"]?.trim() || os.homedir(), scope === "project");
}

function stat(pathname: string): fs.Stats | null {
  try {
    return fs.lstatSync(pathname);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function assertDirectories(root: string, destination: string): void {
  const relative = path.relative(root, destination);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new ConfigSafetyError(`Target escapes its root: ${destination}`);
  }
  let current = root;
  for (const segment of ["", ...relative.split(path.sep).filter(Boolean)]) {
    if (segment) current = path.join(current, segment);
    const existing = assertNotSymlink(current);
    if (existing && !existing.isDirectory()) {
      throw new ConfigSafetyError(`Expected a directory: ${current}`);
    }
  }
}

function sourceSkill(sourceDir: string, name: string): string {
  const dir = path.join(sourceDir, name);
  const source = path.join(dir, "SKILL.md");
  const skillDir = assertNotSymlink(dir);
  const skillFile = assertNotSymlink(source);
  if (!skillDir?.isDirectory() || !skillFile?.isFile()) {
    throw new ConfigSafetyError(`Missing bundled skill: ${name}`);
  }
  return dir;
}

function planTarget(target: SetupTarget, cwd: string, scope: Scope, sourceDir: string, forceMcp: boolean): TargetPlan {
  const { skillsRoot, mcpConfigPath } = targetPaths(target, cwd, scope);
  const root = scope === "project" ? cwd : process.env["HOME"]?.trim() || os.homedir();
  assertDirectories(root, skillsRoot);
  assertDirectories(root, path.dirname(mcpConfigPath));
  const skills: TargetPlan["skills"] = [];
  for (const name of KOLID_SKILLS) {
    const source = sourceSkill(sourceDir, name);
    const dest = path.join(skillsRoot, name);
    const existing = stat(dest);
    if (existing?.isSymbolicLink()) {
      const previous = fs.readlinkSync(dest);
      if (path.resolve(skillsRoot, previous) !== source) skills.push({ dest, source, previous });
    } else if (!existing) {
      skills.push({ dest, source, previous: null });
    }
  }

  const config = readSafeJsonObject(mcpConfigPath);
  const original = config.exists ? config.source : undefined;
  const digest = original === undefined ? undefined : createHash("sha256").update(original).digest("hex");
  const data = config.exists ? config.data : {};
  const servers = data["mcpServers"];
  if (servers !== undefined && (typeof servers !== "object" || servers === null || Array.isArray(servers))) {
    throw new ConfigSafetyError(`Expected mcpServers to be an object: ${mcpConfigPath}`);
  }
  const existingServers = (servers ?? {}) as Record<string, unknown>;
  // Any existing entry may carry user choices (HTTP transport, env, absolute command); replace it only on request.
  const mcpKept = Object.hasOwn(existingServers, "kolid") && !forceMcp;
  const nextContent = mcpKept
    ? undefined
    : `${JSON.stringify({ ...data, mcpServers: { ...existingServers, kolid: buildMcpEntry(target) } }, null, 2)}\n`;
  return { target, skillsRoot, mcpConfigPath, skills, original, digest, nextContent, mcpKept };
}

function assertSkillFresh(dest: string, expected: string | null): void {
  const existing = stat(dest);
  if (expected === null ? existing !== null : !existing?.isSymbolicLink() || fs.readlinkSync(dest) !== expected) {
    throw new ConfigSafetyError(`Skill destination changed during sync: ${dest}`);
  }
}

function replaceSkill(dest: string, source: string, previous: string | null): void {
  assertSkillFresh(dest, previous);
  if (previous === null) {
    fs.symlinkSync(source, dest, "dir");
    return;
  }
  const temp = path.join(path.dirname(dest), `.kolid-link-${randomUUID()}`);
  try {
    fs.symlinkSync(source, temp, "dir");
    fs.renameSync(temp, dest);
  } finally {
    if (stat(temp)?.isSymbolicLink()) fs.unlinkSync(temp);
  }
}

function assertConfigFresh(plan: TargetPlan): void {
  if (plan.nextContent === undefined) return;
  const current = readSafeJsonObject(plan.mcpConfigPath);
  const raw = current.exists ? current.source : undefined;
  const digest = raw === undefined ? undefined : createHash("sha256").update(raw).digest("hex");
  if (digest !== plan.digest || raw !== plan.original) {
    throw new ConfigSafetyError(`MCP config changed during sync: ${plan.mcpConfigPath}`);
  }
}

function assertPlanFresh(plan: TargetPlan, root: string): void {
  assertDirectories(root, plan.skillsRoot);
  assertDirectories(root, path.dirname(plan.mcpConfigPath));
  assertConfigFresh(plan);
  for (const { dest, previous } of plan.skills) assertSkillFresh(dest, previous);
}

function applyTargets(plans: readonly TargetPlan[], cwd: string, scope: Scope): void {
  const root = scope === "project" ? cwd : process.env["HOME"]?.trim() || os.homedir();
  for (const plan of plans) assertPlanFresh(plan, root);

  const undo: { path: string; restore: () => void }[] = [];
  try {
    for (const plan of plans) {
      assertPlanFresh(plan, root);
      if (plan.skills.length) fs.mkdirSync(plan.skillsRoot, { recursive: true });
      for (const { dest, source, previous } of plan.skills) {
        replaceSkill(dest, source, previous);
        undo.push({
          path: dest,
          restore: () => {
            if (previous !== null) replaceSkill(dest, previous, source);
            else {
              assertSkillFresh(dest, source);
              fs.unlinkSync(dest);
            }
          },
        });
      }
      const { mcpConfigPath, original, nextContent } = plan;
      if (nextContent === undefined) continue;
      assertConfigFresh(plan);
      writeFileAtomic(mcpConfigPath, nextContent);
      undo.push({
        path: mcpConfigPath,
        restore: () => {
          const current = readSafeJsonObject(mcpConfigPath);
          if (!current.exists || current.source !== nextContent) {
            throw new ConfigSafetyError("MCP config changed after sync");
          }
          if (original === undefined) fs.unlinkSync(mcpConfigPath);
          else writeFileAtomic(mcpConfigPath, original);
        },
      });
    }
  } catch (error) {
    for (const change of undo.reverse()) {
      try {
        assertDirectories(root, path.dirname(change.path));
        change.restore();
      } catch {
        process.stderr.write(`kolid plugin: could not restore ${change.path}\n`);
      }
    }
    throw error;
  }
}

function parseArgs(args: readonly string[]): {
  action: "list" | "sync";
  scope: Scope;
  targets: SetupTarget[];
  dryRun: boolean;
  forceMcp: boolean;
} {
  const action = args[0];
  if (action !== "list" && action !== "sync") {
    throw new ConfigSafetyError(
      "Usage: kolid plugin <list|sync> [--target omp|agy|all] [--scope global|project] [--dry-run] [--force-mcp]",
    );
  }
  let scope: Scope = "global";
  let targets: SetupTarget[] = ["omp", "agy"];
  let dryRun = false;
  let forceMcp = false;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--dry-run" && action === "sync") dryRun = true;
    else if (arg === "--force-mcp" && action === "sync") forceMcp = true;
    else if (arg === "--scope") {
      const value = args[++i];
      if (value !== "global" && value !== "project") throw new ConfigSafetyError("--scope must be global or project");
      scope = value;
    } else if (arg === "--target") {
      const value = args[++i];
      if (value === "all") targets = ["omp", "agy"];
      else if (value === "omp" || value === "agy") targets = [value];
      else throw new ConfigSafetyError("--target must be omp, agy, or all");
    } else throw new ConfigSafetyError(`Unknown plugin option: ${arg}`);
  }
  return { action, scope, targets, dryRun, forceMcp };
}

function listPlugins(cwd: string, scope: Scope, targets: readonly SetupTarget[]): void {
  const config = readKolidConfig(cwd);
  for (const plugin of config?.plugins ?? []) {
    process.stdout.write(`repo plugin ${JSON.stringify(plugin.id)} (${plugin.type}, ${JSON.stringify(plugin.module)}): ${plugin.enabled === false ? "disabled" : "enabled; explicit trust required"}\n`);
  }
  if (!config?.plugins?.length) process.stdout.write("repo plugins: none\n");
  for (const target of targets) {
    const { skillsRoot, mcpConfigPath } = targetPaths(target, cwd, scope);
    const root = scope === "project" ? cwd : process.env["HOME"]?.trim() || os.homedir();
    assertDirectories(root, skillsRoot);
    assertDirectories(root, path.dirname(mcpConfigPath));
    let linked = 0;
    let local = 0;
    for (const name of KOLID_SKILLS) {
      const skill = path.join(skillsRoot, name);
      const existing = stat(skill);
      if (existing?.isSymbolicLink() && fs.existsSync(path.join(skill, "SKILL.md"))) linked++;
      if (existing?.isDirectory() && fs.existsSync(path.join(skill, "SKILL.md"))) local++;
    }
    const configFile = readSafeJsonObject(mcpConfigPath);
    const servers = configFile.exists ? configFile.data["mcpServers"] : undefined;
    const registered = typeof servers === "object" && servers !== null && Object.hasOwn(servers, "kolid");
    process.stdout.write(`${target} (${scope}): skills ${linked} linked, ${local} local, ${KOLID_SKILLS.length - linked - local} missing; MCP ${registered ? "configured" : "missing"}\n`);
  }
}

export function runPluginCommand(args: readonly string[], cwd: string = process.cwd()): number {
  try {
    const { action, scope, targets, dryRun, forceMcp } = parseArgs(args);
    if (action === "list") {
      listPlugins(cwd, scope, targets);
      return 0;
    }
    const sourceDir = resolveBundledSkillsDir();
    const sourceRoot = assertNotSymlink(sourceDir);
    if (!sourceRoot?.isDirectory()) throw new ConfigSafetyError("Bundled skills directory is unsafe");
    const plans = targets.map((target) => planTarget(target, cwd, scope, sourceDir, forceMcp));
    if (!dryRun) applyTargets(plans, cwd, scope);
    const prefix = dryRun ? "[dry-run] " : "";
    for (const plan of plans) {
      for (const skill of plan.skills) process.stdout.write(`${prefix}${plan.target} skill -> ${skill.dest}\n`);
      if (plan.nextContent !== undefined) process.stdout.write(`${prefix}${plan.target} MCP -> ${plan.mcpConfigPath}\n`);
      if (plan.mcpKept) {
        process.stdout.write(`${prefix}${plan.target} MCP: existing entry kept (${plan.mcpConfigPath}); pass --force-mcp to replace it\n`);
      }
    }
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`kolid plugin: aborted: ${message}\n`);
    return 1;
  }
}
