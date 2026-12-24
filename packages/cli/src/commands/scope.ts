import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { ConfigSafetyError, SCOPE_FILE, writeFileAtomic, type KolidConfig } from "@kolid/harness";
import { globToRegExp } from "@kolid/harness/policy";
import type { SarifLog } from "@kolid/sarif";
import { resolveWorktreeStorePaths, type ResolvedWorktreeStorePaths } from "./graph-paths.js";
import { DEFAULT_TEST_GLOBS, fingerprint } from "./proof-state.js";

/** The part of the repository one task may change, agreed on before the work starts. */
interface Scope {
  allow: string[];
  /** Commit the scope was set on; it says nothing about other lines of work. */
  since: string;
  /** Files already changed at that time, with a hash of their content. */
  before: Record<string, string>;
}

function git(root: string, args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

function hashOf(root: string, path: string): string {
  const abs = join(root, path);
  return lstatSync(abs, { throwIfNoEntry: false })?.isFile() === true ? createHash("sha256").update(readFileSync(abs)).digest("hex") : "absent";
}

function readScope(root: string): Scope | undefined {
  const file = join(root, SCOPE_FILE);
  if (!existsSync(file)) return undefined;
  try {
    const scope = JSON.parse(readFileSync(file, "utf8")) as Partial<Scope>;
    if (Array.isArray(scope.allow) && scope.allow.every((a) => typeof a === "string") && typeof scope.since === "string") {
      return { allow: scope.allow, since: scope.since, before: scope.before ?? {} };
    }
  } catch {
    // Reported below like any other content that is not a scope.
  }
  throw new ConfigSafetyError(`${SCOPE_FILE} cannot be read. A person can remove it with: kolid scope clear`);
}

/** `src/ui` and `src/ui/` mean everything under it. */
function matcher(allow: readonly string[]): (path: string) => boolean {
  const patterns = allow.flatMap((a) => {
    const plain = a.replace(/^\.\//, "").replace(/\/+$/, "");
    return /[*?[{]/.test(plain) ? [plain] : [plain, `${plain}/**`];
  }).map(globToRegExp);
  return (path) => patterns.some((p) => p.test(path));
}

/** Files changed since the scope was set that lie outside it. Undefined when no scope applies here. */
export function outsideScope(paths: ResolvedWorktreeStorePaths, config: KolidConfig | undefined): { scope: Scope; files: string[] } | undefined {
  const root = paths.worktreeRoot;
  const scope = readScope(root);
  if (scope === undefined) return undefined;
  try {
    git(root, ["merge-base", "--is-ancestor", scope.since, "HEAD"]);
  } catch {
    // Another branch, where other work was agreed on.
    return undefined;
  }
  const touched = new Set([
    ...execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", scope.since], { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).split("\0"),
    ...execFileSync("git", ["ls-files", "--others", "--exclude-standard", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).split("\0"),
  ]);
  const inScope = matcher(scope.allow);
  const tests = (config?.proof?.testGlobs ?? DEFAULT_TEST_GLOBS).map(globToRegExp);
  // What a merge from the base branch brought in is not this work, and is no longer a difference from it.
  const files = fingerprint(paths).changed.filter(
    (f) => touched.has(f) && !inScope(f) && !tests.some((t) => t.test(f)) && scope.before[f] !== hashOf(root, f),
  );
  return { scope, files };
}

export function auditScope(paths: ResolvedWorktreeStorePaths, config: KolidConfig | undefined): SarifLog | undefined {
  const found = outsideScope(paths, config);
  if (found === undefined) return undefined;
  const allowed = found.scope.allow.join(", ");
  return {
    version: "2.1.0",
    runs: [{
      tool: { driver: { name: "kolid-scope" } },
      results: found.files.map((uri) => ({
        ruleId: "kolid/out-of-scope",
        level: "error",
        message: { text: `outside what was agreed for this task (${allowed}). Undo it, or ask the person to run: kolid scope add ${uri}` },
        locations: [{ physicalLocation: { artifactLocation: { uri }, region: { startLine: 1 } } }],
      })),
    }],
  };
}

/** Keeps the file out of commits without touching a `.gitignore` that belongs to the project. */
function excludeFromGit(root: string): void {
  const path = git(root, ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"]);
  const line = `/${SCOPE_FILE}`;
  if (existsSync(path) && readFileSync(path, "utf8").split("\n").includes(line)) return;
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `\n${line}\n`);
}

export async function runScopeCommand(args: readonly string[], cwd: string): Promise<number> {
  const [action = "show", ...patterns] = args;
  const usage = (): number => {
    process.stderr.write("Usage: kolid scope [show] | set <path-or-glob>... | add <path-or-glob>... | clear\n");
    return 1;
  };
  if (!["show", "set", "add", "clear"].includes(action) || patterns.some((p) => p.startsWith("-"))) return usage();
  if ((action === "set" || action === "add") === (patterns.length === 0)) return usage();
  const paths = await resolveWorktreeStorePaths(cwd);
  const root = paths.worktreeRoot;
  const file = join(root, SCOPE_FILE);

  if (action === "clear") {
    rmSync(file, { force: true });
    process.stdout.write("[kolid scope] cleared; any file may change.\n");
    return 0;
  }
  const current = readScope(root);
  if (action === "show") {
    if (current === undefined) {
      process.stdout.write("[kolid scope] none set; any file may change.\n");
      return 0;
    }
    const outside = outsideScope(paths, paths.config);
    process.stdout.write(`[kolid scope] ${current.allow.join(", ")} (and tests)\n`);
    if (outside === undefined) process.stdout.write("  set on another branch, so it does not apply here\n");
    for (const f of outside?.files ?? []) process.stdout.write(`  outside: ${f}\n`);
    return outside !== undefined && outside.files.length > 0 ? 1 : 0;
  }
  if (action === "set" && current !== undefined) {
    process.stderr.write(`kolid scope: already set to ${current.allow.join(", ")}. A person can widen it with "kolid scope add", or end it with "kolid scope clear".\n`);
    return 1;
  }
  const { changed } = fingerprint(paths);
  const scope: Scope = current === undefined
    ? { allow: [...patterns], since: git(root, ["rev-parse", "HEAD"]), before: Object.fromEntries(changed.map((f) => [f, hashOf(root, f)])) }
    : { ...current, allow: [...new Set([...current.allow, ...patterns])] };
  excludeFromGit(root);
  mkdirSync(dirname(file), { recursive: true });
  writeFileAtomic(file, `${JSON.stringify(scope, null, 2)}\n`);
  process.stdout.write(`[kolid scope] this task may change: ${scope.allow.join(", ")} (and tests)\n`);
  return 0;
}
