import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { HookDecision } from "@kolid/kernel";
import { tokenizeShellCommand, type ShellSegment } from "./shell-tokenizer.js";

// A guardrail against mistaken edits, not a sandbox: it reads the command line and cannot
// contain a process that writes by other means. The README lists what it does not see.

export const DEFAULT_PROTECTED_PATHS: readonly string[] = [
  ".env",
  ".env.*",
  ".kolid/baseline.sarif",
  ".kolid/scope.json",
  ".kolid/settings-approval.json",
  ".github/workflows/**",
  ".claude/settings.json",
  ".claude/settings.local.json",
  ".claude/hooks/**",
  ".git/hooks/**",
  ".husky/**",
];

const FILE_EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const SHELL_WRAPPERS = new Set(["env", "sudo", "command", "nohup", "time", "nice", "exec", "builtin", "timeout", "rtk"]);
/** `rtk proxy <command>` and its like; any other word after `rtk` is the command itself. */
const RTK_RUNNERS = new Set(["proxy", "bypass", "err", "test", "summary", "run"]);
const SHELL_INTERPRETERS = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh"]);
/** Words that may precede a command inside groups and compound statements. */
const SHELL_KEYWORDS = new Set(["{", "!", "if", "then", "elif", "else", "while", "until", "do"]);
/** Past this many candidate directories the working directory counts as unknown. */
const MAX_CWD_CANDIDATES = 16;
/** Stands for a file name that only arrives at run time, through `xargs` or `find -exec`. */
const UNKNOWN_INPUT = "\u0001input";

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
  // `full` is already normalized: inside a root, slicing gives the same answer far cheaper.
  const relatives = roots.map((root) => {
    const prefix = `${toPosix(root)}/`;
    return full.startsWith(prefix) ? full.slice(prefix.length) : path.posix.relative(prefix, full);
  });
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

/**
 * Follows symlinks, including ones that dangle. Each prefix is looked at once, and nothing
 * below a missing one: a command can name hundreds of paths that do not exist yet.
 */
function symlinkResolver(): (file: string) => string {
  const seen = new Map<string, { real: string; exists: boolean }>();
  const visit = (file: string, hops: number): { real: string; exists: boolean } => {
    const cached = seen.get(file);
    if (cached !== undefined) return cached;
    const parent = path.dirname(file);
    let result = { real: file, exists: true };
    if (parent !== file) {
      const above = visit(parent, hops);
      const real = `${above.real === "/" ? "" : above.real}/${path.basename(file)}`;
      let stat: fs.Stats | undefined;
      try {
        if (above.exists) stat = fs.lstatSync(real, { throwIfNoEntry: false });
      } catch {
        stat = undefined; // e.g. a path below a regular file
      }
      result = stat?.isSymbolicLink() === true && hops < 8
        ? visit(path.resolve(above.real, fs.readlinkSync(real)), hops + 1)
        : { real, exists: stat !== undefined };
    }
    seen.set(file, result);
    return result;
  };
  return (file) => visit(file, 0).real;
}

/**
 * The rule protecting something under `dir`. Only rules anchored at a root count: names protected
 * at any depth (`.env`, `**\/x`) would need a walk of the tree.
 */
function containsProtectedPath(dir: string, patterns: readonly string[], roots: readonly string[]): string | null {
  for (const root of roots) {
    const fromDir = path.posix.relative(dir, toPosix(root));
    // `dir` is the root itself or above it, so it holds every protected path.
    if (fromDir === "" || !(fromDir === ".." || fromDir.startsWith("../"))) return patterns[0] ?? null;
    const parts = path.posix.relative(toPosix(root), dir).split("/");
    if (parts[0] === "..") continue;
    for (const pattern of patterns) {
      const segments = toPosix(pattern).replace(/^\.\//, "").split("/");
      if (segments.length < 2 || segments[0] === "**") continue;
      for (let i = 0; i < segments.length; i++) {
        if (segments[i] === "**") return pattern;
        if (i === parts.length) return pattern;
        if (!globToRegExp(segments[i]!).test(parts[i]!)) break;
      }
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
          (name === "nice" && arg === "-n") ||
          (name === "timeout" && (arg === "-s" || arg === "-k" || arg === "--signal" || arg === "--kill-after"))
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
      // The duration of `timeout 5 cmd`.
      if (name === "timeout" || (name === "rtk" && RTK_RUNNERS.has(arg))) idx++;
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

/** A word a command writes to; `tree` when everything beneath it is affected too. */
interface Written {
  readonly word: string;
  readonly tree?: boolean;
}

function isDirectoryDestination(dest: string, cwds: readonly string[]): boolean {
  if (toPosix(dest).endsWith("/")) return true;
  return cwds.some((cwd) => {
    try {
      return fs.statSync(path.resolve(cwd, dest), { throwIfNoEntry: false })?.isDirectory() === true;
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
  /** Deleting, moving or re-permissioning it also affects everything beneath it. */
  readonly tree?: boolean;
  /** Why `paths` is empty. */
  readonly unknown?: "dynamic-cd" | "piped-input";
}

function resolveTarget({ word: raw, tree = false }: Written, cwd: ShellCwd): MutationTarget {
  if (raw.startsWith(UNKNOWN_INPUT)) return { raw: "<input>", paths: [], unknown: "piped-input" };
  const word = expandHome(toPosix(raw.trim()));
  const shown = raw.replaceAll(UNKNOWN_INPUT, "<input>");
  if (word.startsWith("/")) return { raw: shown, paths: [path.posix.normalize(word)], tree };
  if (cwd.dynamic) return { raw: shown, paths: [], unknown: "dynamic-cd" };
  return { raw: shown, paths: cwd.dirs.map((dir) => path.posix.join(dir, word)), tree };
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
  // The shell applies redirections in its own directory, before any wrapper or command changes it.
  for (const redir of segment.redirections) {
    if (redir.isWrite && redir.target !== "") targets.push(resolveTarget({ word: redir.target }, cwd));
  }

  const stripped = stripWrapperCommands(segment.argv);
  const cmd = commandBasename(stripped.argv[0] ?? "");
  if (cmd === "cd" || cmd === "pushd" || cmd === "popd") {
    changeDirectory(state, segment.operator, literalCdTarget(cmd, stripped.argv.slice(1)));
    return;
  }
  collectCommandTargets(segment.argv, cwd, depth, targets);
}

/** The command `xargs` runs, with the names it reads from stdin in place. */
function xargsCommand(args: readonly string[]): string[] {
  const withValue = /^(-[nPLdaEs]|--(max-args|max-procs|max-lines|max-chars|delimiter|arg-file|eof))$/;
  let placeholder: string | undefined;
  let idx = 0;
  while (idx < args.length && args[idx]!.startsWith("-") && args[idx] !== "-") {
    const arg = args[idx]!;
    if (arg === "--") {
      idx++;
      break;
    }
    const replace = /^(?:-[0rtxpo]*I|-i|--replace=?)(.*)$/.exec(arg);
    if (replace !== null) {
      const separate = replace[1] === "" && arg.endsWith("I");
      placeholder = separate ? args[idx + 1] : replace[1] || "{}";
      idx += separate ? 2 : 1;
      continue;
    }
    idx += withValue.test(arg) ? 2 : 1;
  }
  const command = args.slice(idx);
  if (command.length === 0) return [];
  return placeholder ? command.map((word) => word.replaceAll(placeholder, UNKNOWN_INPUT)) : [...command, UNKNOWN_INPUT];
}

/** `find` changes what is under its starting points through `-delete` and `-exec`. */
function collectFindTargets(args: readonly string[], cwd: ShellCwd, depth: number, targets: MutationTarget[]): void {
  let first = 0;
  while (first < args.length && /^-([HLP]|O\d*|D.*)$/.test(args[first]!)) first++;
  let expression = first;
  while (expression < args.length && !/^(-|\(|\)$|!$|,$)/.test(args[expression]!)) expression++;
  const starts = expression > first ? args.slice(first, expression) : ["."];

  let mutatesMatches = false;
  for (let i = expression; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "-delete") mutatesMatches = true;
    if (/^-f(print0?|ls|printf)$/.test(arg) && args[i + 1] !== undefined) {
      targets.push(resolveTarget({ word: args[i + 1]! }, cwd));
    }
    if (/^-(exec|execdir|ok|okdir)$/.test(arg)) {
      let end = i + 1;
      while (end < args.length && args[end] !== ";" && args[end] !== "+") end++;
      const found: MutationTarget[] = [];
      const command = args.slice(i + 1, end).map((word) => word.replaceAll("{}", UNKNOWN_INPUT));
      collectCommandTargets(command, cwd, depth + 1, found);
      for (const target of found) {
        if (target.unknown === "piped-input") mutatesMatches = true;
        else targets.push(target);
      }
      i = end;
    }
  }
  if (mutatesMatches) targets.push(...starts.map((word) => resolveTarget({ word, tree: true }, cwd)));
}

function collectCommandTargets(
  argv: readonly string[],
  cwd: ShellCwd,
  depth: number,
  targets: MutationTarget[],
): void {
  const stripped = stripWrapperCommands(argv);
  const cmd = commandBasename(stripped.argv[0] ?? "");
  let args: readonly string[] = stripped.argv.slice(1);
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

  if (depth < MAX_SHELL_UNWRAP_DEPTH) {
    // Unwrap nested shells (sh -c, bash -c, ...)
    if (SHELL_INTERPRETERS.has(cmd)) {
      const nested = extractShellScriptArg(args);
      if (nested) collectScriptTargets(nested, { now: inner, failed: inner }, depth + 1, targets);
      return;
    }
    if (cmd === "xargs") return collectCommandTargets(xargsCommand(args), inner, depth + 1, targets);
    if (cmd === "find") return collectFindTargets(args, inner, depth, targets);
  }
  const written: Written[] = [];
  collectMutatorTargets(cmd, args, inner.dirs, written);
  targets.push(...written.filter(({ word }) => word !== "").map((entry) => resolveTarget(entry, inner)));
}

/** Where `cp`, `mv`, `ln` and `install` write, plus the sources they read or move. */
function destinationArgs(args: readonly string[], cwds: readonly string[]): { sources: string[]; written: string[] } {
  const targetDir = extractTargetDirFlag(args);
  const pos = positionalArgs(args, new Set(["-t", "--target-directory", "-S", "--suffix", "-m", "-o", "-g"]));
  if (targetDir === null && pos.length < 2) return { sources: pos, written: [] };
  const dest = targetDir ?? pos.at(-1)!;
  const sources = targetDir === null ? pos.slice(0, -1) : pos;
  const written = [dest];
  // Record combined dest/basename(src) so e.g. `cp foo .github/workflows` is caught
  if (targetDir !== null || sources.length > 1 || isDirectoryDestination(dest, cwds)) {
    written.push(...sources.map((src) => path.posix.join(toPosix(dest), commandBasename(src))));
  }
  return { sources, written };
}

const KOLID_RUNNERS = new Set(["kolid", "npx", "bunx", "pnpm", "pnpx", "yarn", "npm", "node"]);

/** Appends the words `cmd` writes to, as written. */
function collectMutatorTargets(cmd: string, args: readonly string[], cwds: readonly string[], out: Written[]): void {
  const push = (words: readonly string[], tree = false): void => {
    out.push(...words.map((word) => ({ word, tree })));
  };

  // An agent may agree on a scope with `kolid scope set`; widening or ending it is for a person.
  // The same goes for approving weaker gate settings.
  const personOnly = KOLID_RUNNERS.has(cmd) ? /(?:^|\s)(?:\S*\/)?kolid(?:@\S+)?\s+(?:(scope)\s+(?:add|clear)|settings\s+approve)(?:\s|$)/.exec([cmd, ...args].join(" ")) : null;
  if (personOnly !== null) {
    const file = personOnly[1] === "scope" ? "scope.json" : "settings-approval.json";
    // Kolid finds the repository from any directory in it.
    push(Array.from({ length: 12 }, (_, up) => `${"../".repeat(up)}.kolid/${file}`));
    return;
  }

  if (ALL_ARG_MUTATORS.has(cmd)) {
    const recursiveFlag = cmd === "rm" ? /^(-[A-Za-z]*[rR]|--recursive$)/ : /^(-[A-Za-z]*R|--recursive$)/;
    push(positionalArgs(args, new Set(["-s", "-m", "-o", "-g"])), args.some((arg) => recursiveFlag.test(arg)));
    return;
  }

  if (MOVE_MUTATORS.has(cmd)) {
    const { sources, written } = destinationArgs(args, cwds);
    push(sources, true);
    push(written);
    return;
  }

  if (DEST_MUTATORS.has(cmd)) {
    const { sources, written } = destinationArgs(args, cwds);
    push(written);
    // A link is a second name to write through, possibly later in this same command. A relative
    // symlink target is relative to the link's directory, a hard link's to the current one.
    if (cmd === "ln") {
      const linkDir = path.posix.dirname(toPosix(written[0] ?? "."));
      push(sources, true);
      push(sources.filter((src) => !src.startsWith("/")).map((src) => path.posix.join(linkDir, src)), true);
    }
    return;
  }

  if (cmd === "dd") {
    push(args.filter((arg) => arg.startsWith("of=")).map((arg) => arg.slice(3)));
    return;
  }

  if ((cmd === "sed" || cmd === "perl") && hasInPlaceFlag(cmd, args)) {
    const hasExprFlag = args.some((a) => a === "-e" || a === "-f" || a === "--expression" || a === "--file");
    const pos = positionalArgs(args, new Set(["-e", "-f", "--expression", "--file"]));
    // Without -e/-f, the first positional argument is the script expression, not a file
    push(hasExprFlag ? pos : pos.slice(1));
    return;
  }

  if (cmd === "patch") {
    const outIdx = args.findIndex((a) => a === "-o" || a === "--output");
    if (outIdx >= 0 && args[outIdx + 1]) push([args[outIdx + 1]!]);
    push(positionalArgs(args, new Set(["-i", "--input", "-o", "--output", "-p", "--strip", "-d", "--directory"])));
    return;
  }

  if (cmd === "git") {
    const sub = args[0];
    const subArgs = args.slice(1);
    if (sub === "rm" || sub === "mv") {
      push(positionalArgs(subArgs), sub === "mv" || subArgs.some((arg) => /^-[A-Za-z]*r/.test(arg)));
    } else if (sub === "restore") {
      push(positionalArgs(subArgs, new Set(["-s", "--source"])));
    } else if (sub === "checkout") {
      const sep = subArgs.indexOf("--");
      if (sep >= 0) push(subArgs.slice(sep + 1));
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
  const realPath = symlinkResolver();
  /** Spellings of one path: as written, and with symlinks followed. */
  const spellings = (file: string): string[] => [...new Set([file, realPath(file)])];
  if (FILE_EDIT_TOOLS.has(payload.tool_name)) {
    targets = collectFileToolPaths(toolInput).map((raw) => ({ raw, paths: [resolveFromCwd(raw, cwd)] }));
  } else if (payload.tool_name === "Bash" && typeof toolInput.command === "string") {
    targets = extractMutatedTargetsFromCommand(toolInput.command, cwd);
  }

  const roots = new Set([findRepoRoot(cwd)]);
  if (options.projectDir) roots.add(path.resolve(options.projectDir));
  // Walk each directory once: one command can name hundreds of files in it.
  const files = new Map(targets.flatMap((target) => target.paths.map((file) => [file, spellings(file)] as const)));
  const dirs = new Set([...files.values()].flat().map((file) => path.dirname(file)));
  for (const dir of dirs) {
    for (const root of gitRootsFrom(dir)) roots.add(root);
  }
  const protectedPaths = new Set(options.protectedPaths ?? DEFAULT_PROTECTED_PATHS);
  for (const root of roots) {
    for (const pattern of options.loadRootPaths?.(root) ?? []) protectedPaths.add(pattern);
  }

  const patterns = [...protectedPaths];
  const rootList = [...new Set([...roots].flatMap(spellings))];
  for (const { raw, paths, tree, unknown } of targets) {
    if (unknown !== undefined) {
      return {
        allow: false,
        exitCode: 2,
        matchedPath: raw,
        matchedRule: unknown,
        reason: unknown === "dynamic-cd"
          ? `Blocked Bash mutation of relative path "${raw}" after a \`cd\` whose target is not literal; use an absolute path or a literal \`cd\`.`
          : "Blocked a command that changes files whose names arrive at run time (xargs, find -exec); name the files.",
      };
    }
    for (const file of paths.flatMap((target) => files.get(target) ?? [target])) {
      const rule = matchesProtectedPath(file, cwd, patterns, rootList) ??
        (tree ? containsProtectedPath(file, patterns, rootList) : null);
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
