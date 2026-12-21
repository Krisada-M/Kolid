import fs from "node:fs";
import os from "node:os";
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
/** Words that may precede a command inside groups and compound statements. */
const SHELL_KEYWORDS = new Set(["{", "!", "if", "then", "elif", "else", "while", "until", "do"]);
/** Past this many candidate directories the working directory counts as unknown. */
const MAX_CWD_CANDIDATES = 16;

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

const globCache = new Map<string, RegExp>();

/** Supports `*`, `**`, and `?`; every other character matches literally. */
export function globToRegExp(glob: string): RegExp {
  const cached = globCache.get(glob);
  if (cached !== undefined) return cached;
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
  const regex = new RegExp(re);
  globCache.set(glob, regex);
  return regex;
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

/** The command a chain of wrappers runs, and the directories they change into first. */
function stripWrapperCommands(argv: readonly string[]): { argv: readonly string[]; chdirs: string[] } {
  const chdirs: string[] = [];
  let idx = 0;
  while (idx < argv.length) {
    const token = argv[idx]!;
    if (SHELL_KEYWORDS.has(token)) {
      idx++;
      continue;
    }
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
        // `env -C DIR` / `sudo -D DIR`, attached (`-iC.github`), separate, or `--chdir[=]DIR`.
        const chdirFlag = name === "env" ? /^-[i0v]*C(.*)$/ : name === "sudo" ? /^-[A-Za-z]*D(.*)$/ : undefined;
        const attached = chdirFlag?.exec(arg)?.[1] ??
          (chdirFlag !== undefined && arg.startsWith("--chdir=") ? arg.slice("--chdir=".length) : undefined);
        if (attached !== undefined && attached !== "") {
          chdirs.push(attached);
          idx++;
          continue;
        }
        if (attached === "" || (chdirFlag !== undefined && arg === "--chdir")) {
          const dir = argv[idx + 1];
          if (dir !== undefined) chdirs.push(dir);
          idx += 2;
          continue;
        }
        // Consume option value for common wrapper flags like sudo -u user, env -u VAR, nice -n 10
        if (
          (name === "sudo" && (arg === "-u" || arg === "-g" || arg === "-C" || arg === "-h")) ||
          (name === "env" && (arg === "-u" || arg === "-S")) ||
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
  return { argv: argv.slice(idx), chdirs };
}

/** Git global options that take their value as the next word. */
const GIT_VALUE_OPTIONS = new Set([
  "-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--attr-source",
]);

/** Splits off the options before the subcommand; `-C` repeats, each relative to the one before. */
function parseGitGlobals(args: readonly string[]): { args: readonly string[]; chdirs: string[]; workTree?: string } {
  const chdirs: string[] = [];
  let workTree: string | undefined;
  let idx = 0;
  while (idx < args.length && args[idx]!.startsWith("-")) {
    const arg = args[idx]!;
    const value = GIT_VALUE_OPTIONS.has(arg) ? args[idx + 1] : undefined;
    if (arg === "-C" && value !== undefined) chdirs.push(value);
    if (arg === "--work-tree") workTree = value;
    else if (arg.startsWith("--work-tree=")) workTree = arg.slice("--work-tree=".length);
    idx += value === undefined ? 1 : 2;
  }
  return { args: args.slice(idx), chdirs, ...(workTree === undefined ? {} : { workTree }) };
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

function isDirectoryDestination(dest: string, cwds: readonly string[]): boolean {
  if (toPosix(dest).endsWith("/")) return true;
  return cwds.some((cwd) => {
    try {
      return fs.statSync(path.resolve(cwd, dest)).isDirectory();
    } catch {
      return false;
    }
  });
}

/** Where the shell may be: any of `dirs`, or anywhere once a `cd` target was not literal. */
interface ShellCwd {
  readonly dirs: readonly string[];
  readonly dynamic: boolean;
}

interface CwdState {
  now: ShellCwd;
  /** Where the shell still is if an earlier `cd` failed or was skipped. */
  failed: ShellCwd;
}

function unionCwd(a: ShellCwd, b: ShellCwd): ShellCwd {
  const dirs = [...new Set([...a.dirs, ...b.dirs])];
  return dirs.length > MAX_CWD_CANDIDATES
    ? { dirs: dirs.slice(0, MAX_CWD_CANDIDATES), dynamic: true }
    : { dirs, dynamic: a.dynamic || b.dynamic };
}

function expandHome(word: string): string {
  return word === "~" || word.startsWith("~/") ? toPosix(os.homedir()) + word.slice(1) : word;
}

/** `word` as a directory name, or `undefined` when only the running shell knows what it expands to. */
function literalDir(word: string): string | undefined {
  const dir = expandHome(word);
  return /[$`*?[{]/.test(dir) || dir.startsWith("~") ? undefined : dir;
}

/** The directory a `cd`/`pushd`/`popd` moves to, or `undefined` when it cannot be known. */
function literalCdTarget(cmd: string, args: readonly string[]): string | undefined {
  if (cmd === "popd") return undefined;
  const [first] = positionalArgs(args);
  if (first === undefined) return cmd === "cd" ? toPosix(os.homedir()) : undefined;
  if (first === "-" || (cmd === "pushd" && first.startsWith("+"))) return undefined;
  return literalDir(first);
}

/** Where a process started in `from` is after changing into `target`. */
function moveTo(from: ShellCwd, target: string | undefined): ShellCwd {
  if (target === undefined) return { dirs: from.dirs, dynamic: true };
  if (target.startsWith("/")) return { dirs: [path.posix.normalize(target)], dynamic: false };
  return { dirs: from.dirs.map((dir) => path.posix.join(dir, target)), dynamic: from.dynamic };
}

function changeDirectory(state: CwdState, operator: string | undefined, target: string | undefined): void {
  const before = state.now;
  const after = moveTo(before, target);
  state.failed = unionCwd(state.failed, before);
  // After `||`, `|` or `&` the `cd` may not run in this shell at all.
  const certain = operator === undefined || operator === "&&" || operator === ";" || operator === "\n";
  state.now = certain ? after : unionCwd(before, after);
}

export interface MutationTarget {
  /** The word as written in the command. */
  readonly raw: string;
  /** Every path it may resolve to; empty when that cannot be known statically. */
  readonly paths: readonly string[];
}

function resolveTarget(raw: string, cwd: ShellCwd): MutationTarget {
  const word = expandHome(toPosix(raw.trim()));
  if (word.startsWith("/")) return { raw, paths: [path.posix.normalize(word)] };
  return { raw, paths: cwd.dynamic ? [] : cwd.dirs.map((dir) => path.posix.join(dir, word)) };
}

function collectScriptTargets(script: string, start: CwdState, depth: number, out: MutationTarget[]): void {
  // One state per open subshell; a `cd` inside one is forgotten when it closes.
  const states: CwdState[] = [start];
  const open: number[] = [];
  for (const segment of tokenizeShellCommand(script)) {
    let shared = 0;
    while (shared < open.length && open[shared] === segment.subshell[shared]) shared++;
    open.length = shared;
    states.length = shared + 1;
    // Only `&&` proves every `cd` before it succeeded.
    const outer = states[shared]!;
    if (segment.operator !== undefined && segment.operator !== "&&") outer.now = unionCwd(outer.now, outer.failed);
    for (const id of segment.subshell.slice(shared)) {
      open.push(id);
      states.push({ ...states.at(-1)! });
    }
    collectSegmentTargets(segment, depth, states.at(-1)!, out);
  }
}

function collectSegmentTargets(segment: ShellSegment, depth: number, state: CwdState, targets: MutationTarget[]): void {
  const cwd = state.now;
  const out: string[] = [];
  // Always include write redirections (>, >>, >|, &>, 2>, etc.)
  for (const redir of segment.redirections) {
    if (redir.isWrite && redir.target !== "") {
      out.push(redir.target);
    }
  }

  // The shell applies redirections in its own directory, before any wrapper or command changes it.
  targets.push(...out.map((raw) => resolveTarget(raw, cwd)));

  const stripped = stripWrapperCommands(segment.argv);
  const cmd = commandBasename(stripped.argv[0] ?? "");
  let args: readonly string[] = stripped.argv.slice(1);

  if (cmd === "cd" || cmd === "pushd" || cmd === "popd") {
    changeDirectory(state, segment.operator, literalCdTarget(cmd, args));
    return;
  }

  let chdirs = stripped.chdirs;
  let workTree: string | undefined;
  if (cmd === "git") {
    const git = parseGitGlobals(args);
    args = git.args;
    chdirs = [...chdirs, ...git.chdirs];
    workTree = git.workTree;
  }
  let inner = chdirs.reduce((at, dir) => moveTo(at, literalDir(dir)), cwd);
  // Pathspecs are relative to the work tree when the command runs outside it.
  if (workTree !== undefined) inner = unionCwd(inner, moveTo(inner, literalDir(workTree)));

  // Unwrap nested shells (sh -c, bash -c, ...)
  if (SHELL_INTERPRETERS.has(cmd) && depth < MAX_SHELL_UNWRAP_DEPTH) {
    const nested = extractShellScriptArg(args);
    if (nested) collectScriptTargets(nested, { now: inner, failed: inner }, depth + 1, targets);
    return;
  }
  const written: string[] = [];
  collectMutatorTargets(cmd, args, inner.dirs, written);
  targets.push(...written.filter((raw) => raw !== "").map((raw) => resolveTarget(raw, inner)));
}

/** Appends the words `cmd` writes to, as written. */
function collectMutatorTargets(cmd: string, args: readonly string[], cwds: readonly string[], out: string[]): void {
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
      if (pos.length > 2 || isDirectoryDestination(dest, cwds)) {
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

export function extractMutatedTargetsFromCommand(command: string, cwd: string = process.cwd()): MutationTarget[] {
  const targets: MutationTarget[] = [];
  const start: ShellCwd = { dirs: [toPosix(path.resolve(cwd))], dynamic: false };
  collectScriptTargets(command, { now: start, failed: start }, 0, targets);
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

  let targets: readonly MutationTarget[] = [];
  if (FILE_EDIT_TOOLS.has(payload.tool_name)) {
    targets = collectFileToolPaths(toolInput).map((raw) => ({ raw, paths: [resolveFromCwd(raw, cwd)] }));
  } else if (payload.tool_name === "Bash" && typeof toolInput.command === "string") {
    targets = extractMutatedTargetsFromCommand(toolInput.command, cwd);
  }

  const roots = new Set([findRepoRoot(cwd)]);
  if (options.projectDir) roots.add(path.resolve(options.projectDir));
  // Walk each directory once: one command can name hundreds of files in it.
  const dirs = new Set(targets.flatMap((target) => target.paths.map((file) => path.dirname(file))));
  for (const dir of dirs) {
    for (const root of gitRootsFrom(dir)) roots.add(root);
  }
  const protectedPaths = new Set(options.protectedPaths ?? DEFAULT_PROTECTED_PATHS);
  for (const root of roots) {
    for (const pattern of options.loadRootPaths?.(root) ?? []) protectedPaths.add(pattern);
  }

  const patterns = [...protectedPaths];
  const rootList = [...roots];
  for (const { raw, paths } of targets) {
    if (paths.length === 0) {
      return {
        allow: false,
        exitCode: 2,
        matchedPath: raw,
        matchedRule: "dynamic-cd",
        reason: `Blocked Bash mutation of relative path "${raw}" after a \`cd\` whose target is not literal; use an absolute path or a literal \`cd\`.`,
      };
    }
    for (const file of paths) {
      const rule = matchesProtectedPath(file, cwd, patterns, rootList);
      if (rule) {
        return {
          allow: false,
          exitCode: 2,
          matchedPath: raw,
          matchedRule: rule,
          reason: payload.tool_name === "Bash"
            ? `Blocked Bash mutation targeting protected path "${raw}" (rule: ${rule}).`
            : `Blocked ${payload.tool_name} on protected path "${raw}" (rule: ${rule}).`,
        };
      }
    }
  }
  return { allow: true, exitCode: 0 };
}
