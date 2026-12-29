import { execFileSync, spawn } from "node:child_process";
import { constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { LineRange } from "@kolid/store";

/** A file that was edited, and the tests that can run the edited parts. */
export interface ProbeTarget {
  path: string;
  /** Undefined when the whole file is new. */
  ranges?: readonly LineRange[] | undefined;
  tests: readonly string[];
}

export interface Mutation {
  line: number;
  from: string;
  to: string;
  text: string;
}

export interface ProbeReport {
  tried: number;
  /** Changes no test noticed. */
  unnoticed: Array<Mutation & { path: string }>;
  /** Files that could not be judged, and why. */
  skipped: Array<{ path: string; why: string }>;
  /** Stopped by the time limit before trying everything asked for. */
  outOfTime?: boolean | undefined;
  /** Set when nothing could be judged. */
  impossible?: string | undefined;
}

const JS = /\.(?:[cm]?[jt]sx?)$/;
const PYTHON = /\.py$/;
const PROBED = /\.(?:[cm]?[jt]sx?|py|go|rs)$/;
const DEPENDENCIES = new Set(["node_modules", ".venv", "venv", "vendor"]);
const NOT_LOGIC = /^\s*(?:$|\/\/|\/?\*|#|import\b|from\s+\S+\s+import\b|export\s+(?:type|interface|\*|\{)|use\s|package\s|(?:type|interface)\s+\w|@)|\b(?:console|log|logger|logging|slog|tracing)\s*[.:]|\b(?:e?println!|print\()/;

/** Swaps that keep the code valid in every language here, the most telling first. */
const SWAPS: ReadonlyArray<readonly [RegExp, string]> = [
  [/===/, "!=="], [/!==/, "==="], [/(?<![=!<>])==(?!=)/, "!="], [/!=(?!=)/, "=="],
  [/(?<= )<=(?= )/, ">"], [/(?<= )>=(?= )/, "<"], [/(?<= )<(?= )/, ">="], [/(?<= )>(?= )/, "<="],
  [/&&/, "||"], [/(?<= )\|\|(?= )/, "&&"], [/(?<= )and(?= )/, "or"], [/(?<= )or(?= )/, "and"],
  [/\btrue\b/, "false"], [/\bfalse\b/, "true"], [/\bTrue\b/, "False"], [/\bFalse\b/, "True"],
  [/(?<=[(\s])!(?=[\w(])/, ""], [/(?<=\bif )not /, ""],
  [/(?<![\w.])\d+(?![\w.])/, "+1"],
];
/** These need no type to agree, so they are for languages that run without a compiler. */
const LOOSE_SWAPS: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<= )\+(?= )/, "-"], [/(?<= )-(?= )/, "+"], [/(?<= )\*(?= )/, "/"],
];

/** Quoted text and trailing comments, blanked without moving anything. */
const codeOnly = (line: string): string =>
  line.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, (s) => `"${"\0".repeat(Math.max(0, s.length - 2))}"`).replace(/\s(?:\/\/|#\s).*$/, (s) => "\0".repeat(s.length));

/** One small mistake for each line that has room for one. */
export function mutationsOf(path: string, source: string, ranges: readonly LineRange[] | undefined): Mutation[] {
  if (!PROBED.test(path)) return [];
  const loose = JS.test(path) || PYTHON.test(path);
  const lines = source.split("\n");
  const edited = (n: number): boolean => ranges === undefined || ranges.some((r) => r.start <= n && n <= r.end);
  return lines.flatMap((text, i): Mutation[] => {
    if (!edited(i + 1) || NOT_LOGIC.test(text)) return [];
    const code = codeOnly(text);
    for (const [pattern, swap] of loose ? [...SWAPS, ...LOOSE_SWAPS] : SWAPS) {
      const m = pattern.exec(code);
      if (m === null) continue;
      const to = swap === "+1" ? String(Number(m[0]) + 1) : swap;
      return [{ line: i + 1, from: m[0].trim(), to, text: text.slice(0, m.index) + to + text.slice(m.index + m[0].length) }];
    }
    const result = loose ? /^(\s*return )(?!undefined|None)(\S.*?)(;?)\s*$/.exec(text) : null;
    // A value that goes on over the next lines cannot be cut here.
    if (result !== null && !/[([{,]$/.test(result[2] ?? "")) {
      const nothing = JS.test(path) ? "undefined" : "None";
      return [{ line: i + 1, from: (result[2] ?? "").slice(0, 40), to: nothing, text: `${result[1]}${nothing}${result[3]}` }];
    }
    return [];
  });
}

/** Takes one from each list in turn, so that every file gets its share. */
function inTurn<T>(lists: ReadonlyArray<readonly T[]>, count: number): T[] {
  const out: T[] = [];
  for (let i = 0; out.length < count && lists.some((l) => i < l.length); i++) {
    for (const l of lists) if (i < l.length && out.length < count) out.push(l[i] as T);
  }
  return out;
}

/** Spreads the picks over the edited lines instead of taking the first ones. */
function spread<T>(list: readonly T[], count: number): T[] {
  if (list.length <= count) return [...list];
  return Array.from({ length: count }, (_, i) => list[Math.floor((i * list.length) / count)] as T);
}

/** The worktree without what Git ignores, except installed packages, which are linked. */
function copyWorktree(root: string): string {
  const list = (args: string[]): string[] => execFileSync("git", ["ls-files", "-z", "--exclude-standard", ...args], { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).split("\0").filter((p) => p !== "");
  const copy = mkdtempSync(join(tmpdir(), "kolid-probe-"));
  try {
    for (const file of new Set(list(["-co"]))) {
      const from = join(root, file);
      const stat = lstatSync(from, { throwIfNoEntry: false });
      if (stat === undefined || stat.isDirectory()) continue;
      const to = join(copy, file);
      mkdirSync(dirname(to), { recursive: true });
      if (stat.isSymbolicLink()) symlinkSync(readlinkSync(from), to);
      else copyFileSync(from, to, constants.COPYFILE_FICLONE);
    }
    for (const ignored of list(["-oi", "--directory"])) {
      const path = ignored.replace(/\/$/, "");
      if (!DEPENDENCIES.has(basename(path))) continue;
      mkdirSync(dirname(join(copy, path)), { recursive: true });
      symlinkSync(join(root, path), join(copy, path), "junction");
    }
    return copy;
  } catch (error) {
    rmSync(copy, { recursive: true, force: true });
    throw error;
  }
}

/** Tests named after the file, or beside it. They are the likeliest to notice, and few. */
export function nearest(path: string, tests: readonly string[]): string[] {
  const stem = basename(path).replace(/\..*$/, "");
  const named = tests.filter((t) => basename(t).split(/[._-]/).includes(stem) || basename(t).startsWith(`${stem}.`) || basename(t).startsWith(`${stem}_test.`));
  return named.length > 0 ? named : tests.filter((t) => dirname(t) === dirname(path));
}

/** Whether the command passes. One that takes too long, as after a broken loop condition, does not. */
export function passes(command: string, cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    // A group of its own, so that everything the shell started can be stopped with it.
    const child = spawn(command, { cwd, env, shell: true, stdio: "ignore", detached: process.platform !== "win32" });
    const timer = setTimeout(() => {
      try {
        if (child.pid !== undefined && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
      resolve(false);
    }, timeoutMs);
    child.once("error", () => (clearTimeout(timer), resolve(false)));
    child.once("exit", (code) => (clearTimeout(timer), resolve(code === 0)));
  });
}

const SLOW_START_MS = 5_000;

export interface ProbeOptions {
  root: string;
  cacheRoot: string;
  count: number;
  budgetMs: number;
  /** The test command for these files. */
  command: (tests: readonly string[]) => string;
}

/**
 * Makes small mistakes in the edited lines, one at a time, and sees whether the tests notice. Works
 * on a copy: whatever happens here, the person's files stay as they are.
 */
export async function probe(targets: readonly ProbeTarget[], options: ProbeOptions): Promise<ProbeReport> {
  const report: ProbeReport = { tried: 0, unnoticed: [], skipped: [] };
  const found = targets.map((t) => ({ target: t, mutations: mutationsOf(t.path, readFileSync(join(options.root, t.path), "utf8"), t.ranges) })).filter((f) => f.mutations.length > 0);
  for (const { target } of found) if (target.tests.length === 0) report.skipped.push({ path: target.path, why: "no test reaches it" });
  const usable = found.filter((f) => f.target.tests.length > 0);
  if (usable.length === 0) return report;

  const copy = copyWorktree(options.root);
  const remove = (): void => rmSync(copy, { recursive: true, force: true });
  process.once("exit", remove);
  try {
    // Build output for the copy, kept between runs because compiling from nothing takes minutes.
    const env = { ...process.env, CARGO_TARGET_DIR: join(options.cacheRoot, "probe-target") };
    const until = Date.now() + options.budgetMs;
    const all = [...new Set(usable.flatMap((f) => f.target.tests))];
    const started = Date.now();
    if (!(await passes(options.command(all), copy, env, options.budgetMs))) {
      return { ...report, impossible: "the tests do not pass in a copy of the repository, so what they notice cannot be told" };
    }
    let usual = Date.now() - started;
    if (usual > SLOW_START_MS) {
      // The first run may have compiled everything. How long a mistake may take depends on a normal one.
      const again = Date.now();
      await passes(options.command(all), copy, env, options.budgetMs);
      usual = Math.min(usual, Date.now() - again);
    }
    const timeout = Math.max(10_000, usual * 3 + 5_000);

    /** Whether every test passes, asking the nearest first: one that notices settles it. */
    const unseen = async ({ path, tests }: ProbeTarget): Promise<boolean> => {
      const near = nearest(path, tests);
      const some = near.length > 0 && options.command(near) !== options.command(tests);
      if (some && !(await passes(options.command(near), copy, env, timeout))) return false;
      return passes(options.command(tests), copy, env, timeout);
    };

    const ready: typeof usable = [];
    for (const f of usable) {
      if (Date.now() > until) break;
      const file = join(copy, f.target.path);
      const source = readFileSync(file);
      writeFileSync(file, "<<< not a program >>>\n");
      const blind = await unseen(f.target);
      writeFileSync(file, source);
      if (blind) report.skipped.push({ path: f.target.path, why: "its tests pass even when it cannot be parsed, so they do not load it from source" });
      else ready.push(f);
    }

    const share = Math.ceil(options.count / Math.max(1, ready.length));
    const picked = inTurn(ready.map((f) => spread(f.mutations, Math.max(share, options.count - ready.length + 1)).map((m) => ({ ...f, m }))), options.count);
    for (const { target, m } of picked) {
      if (Date.now() > until) {
        report.outOfTime = true;
        break;
      }
      const file = join(copy, target.path);
      const source = readFileSync(file, "utf8");
      const lines = source.split("\n");
      lines[m.line - 1] = m.text;
      writeFileSync(file, lines.join("\n"));
      if (await unseen(target)) report.unnoticed.push({ ...m, path: target.path });
      writeFileSync(file, source);
      report.tried++;
    }
    return report;
  } finally {
    remove();
    process.off("exit", remove);
  }
}
