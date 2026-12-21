import fs from "node:fs";
import path from "node:path";
import type { HookDecision } from "@kolid/kernel";
import { tokenizeShellCommand, type ShellSegment } from "./shell-tokenizer.js";

export const DEFAULT_PROTECTED_PATHS: readonly string[] = [
  ".env",
  ".env.*",
  ".kolid/baseline.sarif",
  ".github/workflows/**",
  ".claude/settings.json",
  ".claude/settings.local.json",
  ".claude/hooks/**",
  ".git/hooks/**",
  ".husky/**",
];

const FILE_EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const SHELL_WRAPPERS = new Set(["env", "sudo", "command", "nohup", "time", "nice", "exec", "builtin"]);
const SHELL_INTERPRETERS = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh"]);

const ALL_ARG_MUTATORS = new Set([
  "rm",
  "unlink",
  "shred",
  "touch",
  "truncate",
  "tee",
  "chmod",
  "chown",
  "chgrp",
  "chattr",
]);

const DEST_MUTATORS = new Set(["cp", "install", "ln"]);
const MOVE_MUTATORS = new Set(["mv"]);

const MAX_SHELL_UNWRAP_DEPTH = 5;

function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

/** `dir` and its ancestors that hold `.git` (directory, or file in worktrees and submodules), nearest first. */
function gitRootsFrom(dir: string): string[] {
  const roots: string[] = [];
  for (let current = path.resolve(dir); ; current = path.dirname(current)) {
    if (fs.existsSync(path.join(current, ".git"))) roots.push(current);
    if (path.dirname(current) === current) return roots;
  }
}

/** Nearest ancestor of `cwd` holding `.git`; `cwd` itself otherwise. */
export function findRepoRoot(cwd: string): string {
  return gitRootsFrom(cwd)[0] ?? path.resolve(cwd);
}

/** Relative paths resolve from `cwd`. */
function resolveFromCwd(rawPath: string, cwd: string): string {
  const posixRaw = toPosix(rawPath.trim());
  return posixRaw.startsWith("/")
    ? path.posix.normalize(posixRaw)
    : path.posix.join(toPosix(path.resolve(cwd)), posixRaw);
}

/** Supports `*`, `**`, and `?`; every other character matches literally. */
export function globToRegExp(glob: string): RegExp {
  const normalized = toPosix(glob).replace(/^\.\//, "");
  let re = "^";
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]!;
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  re += "$";
  return new RegExp(re);
}

export function matchesProtectedPath(
  rawPath: string,
  cwd: string,
  patterns: readonly string[] = DEFAULT_PROTECTED_PATHS,
  roots: readonly string[] = [findRepoRoot(cwd), ...gitRootsFrom(path.dirname(resolveFromCwd(rawPath, cwd)))],
): string | null {
  if (!rawPath || rawPath.startsWith("-")) return null;
  const full = resolveFromCwd(rawPath, cwd);
  const relatives = roots.map((root) => path.posix.relative(toPosix(root), full));
  const base = path.posix.basename(full);

  for (const pattern of patterns) {
    const normalizedPattern = toPosix(pattern).replace(/^\.\//, "");
    const regex = globToRegExp(normalizedPattern);

    if (relatives.some((relative) => regex.test(relative))) {
      return pattern;
    }

    // Simple basename patterns like ".env" or ".env.*" protect files at any depth
    if (!normalizedPattern.includes("/") && regex.test(base)) {
      return pattern;
    }
  }

  return null;
}

function commandBasename(cmd: string): string {
  return path.posix.basename(toPosix(cmd));
}

function stripWrapperCommands(argv: readonly string[]): readonly string[] {
  let idx = 0;
  while (idx < argv.length) {
    const token = argv[idx]!;
    const name = commandBasename(token);
    if (!SHELL_WRAPPERS.has(name)) {
      break;
    }
    idx++;
    while (idx < argv.length) {
      const arg = argv[idx]!;
      if (arg === "--") {
        idx++;
        break;
      }
      if (arg.startsWith("-")) {
        // Consume option value for common wrapper flags like sudo -u user, env -C dir, nice -n 10
        if (
          (name === "sudo" && (arg === "-u" || arg === "-g" || arg === "-C" || arg === "-h")) ||
          (name === "env" && (arg === "-u" || arg === "-C" || arg === "-S")) ||
          (name === "nice" && arg === "-n")
        ) {
          idx += 2;
          continue;
        }
        idx++;
        continue;
      }
      if (name === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) {
        idx++;
        continue;
      }
      break;
    }
  }
  return argv.slice(idx);
}

function positionalArgs(args: readonly string[], flagsWithValue: ReadonlySet<string> = new Set()): string[] {
  const result: string[] = [];
  let endOfFlags = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (endOfFlags) {
      result.push(arg);
      continue;
    }
    if (arg === "--") {
      endOfFlags = true;
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) {
      if (flagsWithValue.has(arg)) {
        i++;
      }
      continue;
    }
    result.push(arg);
  }
  return result;
}

function extractTargetDirFlag(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (arg === "-t" || arg === "--target-directory") {
      return args[i + 1] ?? null;
    }
    if (arg.startsWith("--target-directory=")) {
      return arg.slice("--target-directory=".length);
    }
  }
  return null;
}

function extractShellScriptArg(args: readonly string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (arg === "-c" || (arg.startsWith("-") && !arg.startsWith("--") && arg.includes("c"))) {
      return args[i + 1] ?? null;
    }
  }
  return null;
}

function hasInPlaceFlag(cmd: string, args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === "--") break;
    if (cmd === "sed") {
      if (arg === "-i" || arg.startsWith("-i") || arg === "--in-place" || arg.startsWith("--in-place=")) {
        return true;
      }
      if (arg.startsWith("-") && !arg.startsWith("--") && arg.includes("i")) {
        return true;
      }
    }
    if (cmd === "perl") {
      if (arg === "-i" || arg.startsWith("-i") || (arg.startsWith("-") && !arg.startsWith("--") && arg.includes("i"))) {
        return true;
      }
    }
  }
  return false;
}

function isDirectoryDestination(dest: string, cwd: string | undefined): boolean {
  if (toPosix(dest).endsWith("/")) return true;
  if (!cwd) return false;
  try {
    const resolved = path.isAbsolute(dest) ? dest : path.resolve(cwd, dest);
    return fs.statSync(resolved).isDirectory();
  } catch {
    return false;
  }
}

function collectSegmentTargets(
  segment: ShellSegment,
  depth: number,
  cwd: string | undefined,
  out: string[],
): void {
  // Always include write redirections (>, >>, >|, &>, 2>, etc.)
  for (const redir of segment.redirections) {
    if (redir.isWrite && redir.target) {
      out.push(redir.target);
    }
  }

  const effectiveArgv = stripWrapperCommands(segment.argv);
  if (effectiveArgv.length === 0) return;

  const cmd = commandBasename(effectiveArgv[0]!);
  const args = effectiveArgv.slice(1);

  // Unwrap nested shells (sh -c, bash -c, ...)
  if (SHELL_INTERPRETERS.has(cmd) && depth < MAX_SHELL_UNWRAP_DEPTH) {
    const nested = extractShellScriptArg(args);
    if (nested) {
      for (const child of tokenizeShellCommand(nested)) {
        collectSegmentTargets(child, depth + 1, cwd, out);
      }
    }
    return;
  }

  if (ALL_ARG_MUTATORS.has(cmd)) {
    out.push(...positionalArgs(args, new Set(["-s", "-m", "-o", "-g"])));
    return;
  }

  if (MOVE_MUTATORS.has(cmd)) {
    const targetDir = extractTargetDirFlag(args);
    const pos = positionalArgs(args, new Set(["-t", "--target-directory", "-S", "--suffix"]));
    out.push(...pos);
    if (targetDir) out.push(targetDir);
    return;
  }

  if (DEST_MUTATORS.has(cmd)) {
    const targetDir = extractTargetDirFlag(args);
    const pos = positionalArgs(args, new Set(["-t", "--target-directory", "-S", "--suffix", "-m", "-o", "-g"]));
    if (targetDir) {
      out.push(targetDir);
      // Record combined targetDir/basename(src) so e.g. `cp foo .github/workflows` is caught
      for (const src of pos) {
        out.push(path.posix.join(toPosix(targetDir), commandBasename(src)));
      }
    } else if (pos.length >= 2) {
      const dest = pos[pos.length - 1]!;
      out.push(dest);
      if (pos.length > 2 || isDirectoryDestination(dest, cwd)) {
        for (const src of pos.slice(0, -1)) {
          out.push(path.posix.join(toPosix(dest), commandBasename(src)));
        }
      }
    }
    return;
  }

  if (cmd === "dd") {
    for (const arg of args) {
      if (arg.startsWith("of=")) {
        out.push(arg.slice(3));
      }
    }
    return;
  }

  if ((cmd === "sed" || cmd === "perl") && hasInPlaceFlag(cmd, args)) {
    const hasExprFlag = args.some((a) => a === "-e" || a === "-f" || a === "--expression" || a === "--file");
    const pos = positionalArgs(args, new Set(["-e", "-f", "--expression", "--file"]));
    // Without -e/-f, the first positional argument is the script expression, not a file
    const fileArgs = hasExprFlag ? pos : pos.slice(1);
    out.push(...fileArgs);
    return;
  }

  if (cmd === "patch") {
    const outIdx = args.findIndex((a) => a === "-o" || a === "--output");
    if (outIdx >= 0 && args[outIdx + 1]) {
      out.push(args[outIdx + 1]!);
    }
    out.push(...positionalArgs(args, new Set(["-i", "--input", "-o", "--output", "-p", "--strip", "-d", "--directory"])));
    return;
  }

  if (cmd === "git") {
    const sub = args[0];
    const subArgs = args.slice(1);
    if (sub === "rm" || sub === "mv") {
      out.push(...positionalArgs(subArgs));
    } else if (sub === "restore") {
      out.push(...positionalArgs(subArgs, new Set(["-s", "--source"])));
    } else if (sub === "checkout") {
      const sep = subArgs.indexOf("--");
      if (sep >= 0) {
        out.push(...subArgs.slice(sep + 1));
      }
    }
  }
}

export function extractMutatedTargetsFromCommand(command: string, cwd?: string): string[] {
  const targets: string[] = [];
  for (const segment of tokenizeShellCommand(command)) {
    collectSegmentTargets(segment, 0, cwd, targets);
  }
  return targets;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collectFileToolPaths(toolInput: Record<string, unknown>): string[] {
  const paths: string[] = [];
  for (const key of ["file_path", "notebook_path", "path"]) {
    const v = toolInput[key];
    if (typeof v === "string" && v.length > 0) {
      paths.push(v);
    }
  }
  if (Array.isArray(toolInput.edits)) {
    for (const edit of toolInput.edits) {
      if (isPlainRecord(edit) && typeof edit.file_path === "string" && edit.file_path.length > 0) {
        paths.push(edit.file_path);
      }
    }
  }
  return paths;
}

export interface EvaluatePreToolOptions {
  readonly cwd?: string;
  readonly protectedPaths?: readonly string[];
  /** Claude Code's `CLAUDE_PROJECT_DIR`: a protected root even without `.git`. */
  readonly projectDir?: string | undefined;
  /** Rules configured at one root; merged across every root the call touches. */
  readonly loadRootPaths?: (root: string) => readonly string[];
}

const GIT_REPAIR_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  checkout: new Set(["--theirs", "--ours", "--merge", "-m", "--"]),
  restore: new Set(["--theirs", "--ours", "--merge", "-m", "--staged", "-S", "--worktree", "-W", "--"]),
};

function payloadCwd(payload: Record<string, unknown>, options: EvaluatePreToolOptions): string {
  return typeof payload.cwd === "string" && payload.cwd.length > 0 ? payload.cwd : (options.cwd ?? process.cwd());
}

/**
 * True when the tool call can only rewrite `filePath`: a file-edit tool whose every target is that file,
 * or one plain `git checkout|restore [flags] <filePath>` with no chaining, redirection, or env prefix.
 */
export function targetsOnlyFile(payload: unknown, filePath: string, options: EvaluatePreToolOptions = {}): boolean {
  if (!isPlainRecord(payload) || typeof payload.tool_name !== "string") return false;
  const cwd = payloadCwd(payload, options);
  const target = toPosix(path.resolve(filePath));
  const isTarget = (raw: string) => resolveFromCwd(raw, cwd) === target;
  const toolInput = isPlainRecord(payload.tool_input) ? payload.tool_input : {};

  if (FILE_EDIT_TOOLS.has(payload.tool_name)) {
    const paths = collectFileToolPaths(toolInput);
    return paths.length > 0 && paths.every(isTarget);
  }
  if (payload.tool_name !== "Bash" || typeof toolInput.command !== "string") return false;

  const segments = tokenizeShellCommand(toolInput.command);
  const segment = segments[0];
  if (segments.length !== 1 || segment === undefined) return false;
  if (segment.redirections.length > 0 || segment.envAssignments.length > 0) return false;
  const [git, subcommand, ...args] = segment.argv;
  const flags = subcommand === undefined ? undefined : GIT_REPAIR_FLAGS[subcommand];
  if (git !== "git" || flags === undefined) return false;
  const files = args.filter((arg) => !flags.has(arg) && !(subcommand === "restore" && arg.startsWith("--source=")));
  return files.length > 0 && files.every((arg) => !arg.startsWith("-") && isTarget(arg));
}

export function evaluatePreToolUse(payload: unknown, options: EvaluatePreToolOptions = {}): HookDecision {
  if (!isPlainRecord(payload) || typeof payload.tool_name !== "string" || payload.tool_name.length === 0) {
    return {
      allow: false,
      exitCode: 2,
      reason: "Invalid PreToolUse payload: missing tool_name (fail-closed).",
    };
  }

  const cwd = payloadCwd(payload, options);
  const toolInput = isPlainRecord(payload.tool_input) ? payload.tool_input : {};

  let targets: string[] = [];
  if (FILE_EDIT_TOOLS.has(payload.tool_name)) {
    targets = collectFileToolPaths(toolInput);
  } else if (payload.tool_name === "Bash" && typeof toolInput.command === "string") {
    targets = extractMutatedTargetsFromCommand(toolInput.command, cwd);
  }

  const roots = new Set([findRepoRoot(cwd)]);
  if (options.projectDir) roots.add(path.resolve(options.projectDir));
  for (const target of targets) {
    for (const root of gitRootsFrom(path.dirname(resolveFromCwd(target, cwd)))) roots.add(root);
  }
  const protectedPaths = new Set(options.protectedPaths ?? DEFAULT_PROTECTED_PATHS);
  for (const root of roots) {
    for (const pattern of options.loadRootPaths?.(root) ?? []) protectedPaths.add(pattern);
  }

  const patterns = [...protectedPaths];
  const rootList = [...roots];
  for (const target of targets) {
    const rule = matchesProtectedPath(target, cwd, patterns, rootList);
    if (rule) {
      return {
        allow: false,
        exitCode: 2,
        matchedPath: target,
        matchedRule: rule,
        reason: payload.tool_name === "Bash"
          ? `Blocked Bash mutation targeting protected path "${target}" (rule: ${rule}).`
          : `Blocked ${payload.tool_name} on protected path "${target}" (rule: ${rule}).`,
      };
    }
  }
  return { allow: true, exitCode: 0 };
}
