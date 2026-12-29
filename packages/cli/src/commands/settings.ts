import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SETTINGS_APPROVAL_FILE, writeFileAtomic, type KolidConfig } from "@kolid/harness";
import { evaluateRatchet, parseSarifLog, type SarifLog } from "@kolid/sarif";
import { commitExists, DEFAULT_BASE_REF, resolveWorktreeStorePaths, usualBase, type ResolvedWorktreeStorePaths } from "./graph-paths.js";

const DEFAULT_BASELINE = ".kolid/baseline.sarif";

interface Approval {
  weaker: string;
  /** Commit it was given on; it says nothing about other lines of work. */
  since: string;
}

function tryGit(root: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 256 * 1024 * 1024 });
  } catch {
    return undefined;
  }
}

function configAt(root: string, sha: string): KolidConfig | undefined {
  const raw = tryGit(root, ["show", `${sha}:kolid.json`]);
  if (raw === undefined) return undefined;
  try {
    const config: unknown = JSON.parse(raw);
    return typeof config === "object" && config !== null && !Array.isArray(config) ? (config as KolidConfig) : undefined;
  } catch {
    return undefined;
  }
}

/** The same text for the same value, whatever the order of keys. */
function stable(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    typeof v === "object" && v !== null && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v,
  ) ?? "unset";
}

const STANDARDS = { off: 0, warn: 1, block: 2 } as const;

/** Every setting that asks for less than before. Stricter settings are not listed. */
export function weakerSettings(before: KolidConfig, after: KolidConfig | undefined): string[] {
  if (after === undefined) return ["kolid.json was removed"];
  const found: string[] = [];
  const changed = (name: string, from: unknown, to: unknown): void => {
    if (stable(from) !== stable(to)) found.push(`"${name}" changed from ${stable(from)} to ${stable(to)}`);
  };
  const turnedOff = (name: string, from: boolean | undefined, to: boolean | undefined): void => {
    if (from === true && to !== true) found.push(`"${name}" was turned off`);
  };
  const missing = (name: string, from: readonly unknown[] = [], to: readonly unknown[] = []): void => {
    const kept = new Set(to.map(stable));
    for (const entry of from) if (!kept.has(stable(entry))) found.push(`"${name}" no longer has ${stable(entry)}`);
  };

  changed("baseRef", before.baseRef ?? DEFAULT_BASE_REF, after.baseRef ?? DEFAULT_BASE_REF);
  turnedOff("contracts", before.contracts, after.contracts);
  if (STANDARDS[after.standards ?? "warn"] < STANDARDS[before.standards ?? "warn"]) changed("standards", before.standards ?? "warn", after.standards ?? "warn");
  for (const id of ["ts", "rust", "sql", "json", "go", "python"] as const) {
    if (before.domains?.[id] !== false && after.domains?.[id] === false) found.push(`"domains.${id}" was turned off`);
  }
  const bytes = after.cache?.maxFileBytes;
  if (bytes !== undefined && bytes < (before.cache?.maxFileBytes ?? 2 * 1024 * 1024)) changed("cache.maxFileBytes", before.cache?.maxFileBytes, bytes);
  missing("protectedPaths", before.protectedPaths, after.protectedPaths);
  if ((after.hooks?.stopMaxRetries ?? 2) < (before.hooks?.stopMaxRetries ?? 2)) changed("hooks.stopMaxRetries", before.hooks?.stopMaxRetries, after.hooks?.stopMaxRetries);

  if (before.proof !== undefined && after.proof === undefined) found.push('"proof" was removed');
  if (before.proof !== undefined && after.proof !== undefined) {
    changed("proof.command", before.proof.command, after.proof.command);
    changed("proof.testGlobs", before.proof.testGlobs, after.proof.testGlobs);
    if (before.proof.selection !== "symbol" && after.proof.selection === "symbol") changed("proof.selection", before.proof.selection ?? "file", "symbol");
  }

  if (before.sarif?.failOnSeverity === "warning" && after.sarif?.failOnSeverity !== "warning") changed("sarif.failOnSeverity", "warning", after.sarif?.failOnSeverity ?? "error");
  changed("sarif.baselinePath", before.sarif?.baselinePath ?? DEFAULT_BASELINE, after.sarif?.baselinePath ?? DEFAULT_BASELINE);
  for (const tool of before.sarif?.tools ?? []) {
    if (tool.enabled !== false && !(after.sarif?.tools ?? []).some((t) => t.name === tool.name && t.command === tool.command && t.enabled !== false)) {
      found.push(`"sarif.tools" ${tool.name} was removed, disabled or changed`);
    }
  }
  for (const plugin of before.plugins ?? []) {
    if (plugin.enabled !== false && !(after.plugins ?? []).some((p) => p.id === plugin.id && p.type === plugin.type && p.module === plugin.module && p.enabled !== false)) {
      found.push(`"plugins" ${plugin.id} was removed, disabled or changed`);
    }
  }

  const [was, is] = [before.style ?? {}, after.style ?? {}];
  missing("style.architecture.forbiddenImports", was.architecture?.forbiddenImports, is.architecture?.forbiddenImports);
  if ((was.naming?.files ?? "any") !== "any") changed("style.naming.files", was.naming?.files, is.naming?.files);
  if ((was.naming?.files ?? "any") !== "any" || (was.naming?.overrides ?? []).length > 0) changed("style.naming.overrides", was.naming?.overrides ?? [], is.naming?.overrides ?? []);
  turnedOff("style.exports.forbidDefaultExport", was.exports?.forbidDefaultExport, is.exports?.forbidDefaultExport);
  if (was.exports?.forbidDefaultExport === true) {
    const known = new Set(was.exports.allowDefaultExportGlobs);
    for (const glob of is.exports?.allowDefaultExportGlobs ?? []) if (!known.has(glob)) found.push(`"style.exports.allowDefaultExportGlobs" now has ${stable(glob)}`);
  }
  for (const key of ["forbidAny", "preferNodeProtocol", "noConsoleLog"] as const) turnedOff(`style.constraints.${key}`, was.constraints?.[key], is.constraints?.[key]);
  if (was.constraints?.forbidAny === true && was.constraints.allowAnyInTests !== true && is.constraints?.allowAnyInTests === true) found.push('"style.constraints.allowAnyInTests" was turned on');
  for (const key of ["maxFileLines", "maxFunctionLines", "maxNesting", "maxParams"] as const) {
    const limit = was.constraints?.[key];
    if (limit !== undefined && (is.constraints?.[key] ?? Number.POSITIVE_INFINITY) > limit) changed(`style.constraints.${key}`, limit, is.constraints?.[key]);
  }
  return found;
}

/** Findings the baseline accepts now and did not accept before. Each side is read where its own settings put it. */
function newDebt(root: string, sha: string, before: KolidConfig, after: KolidConfig | undefined): string[] {
  const now = join(root, after?.sarif?.baselinePath ?? DEFAULT_BASELINE);
  if (!existsSync(now)) return [];
  const raw = tryGit(root, ["show", `${sha}:${before.sarif?.baselinePath ?? DEFAULT_BASELINE}`]);
  const empty: SarifLog = { version: "2.1.0", runs: [] };
  const added = evaluateRatchet([parseSarifLog(readFileSync(now, "utf8"))], raw === undefined ? empty : parseSarifLog(raw), {
    failOnSeverity: before.sarif?.failOnSeverity,
  }).blockingFindings;
  if (added.length === 0) return [];
  const id = createHash("sha256").update(added.map((f) => f.compositeKey).sort().join("\n")).digest("hex").slice(0, 10);
  const where = [...new Set(added.map((f) => f.uri))].slice(0, 3).join(", ");
  return [`the baseline accepts ${added.length} finding(s) it did not before (${where}; ${id})`];
}

/** How the gate itself was made easier to pass since the base. Reads the base, so a change cannot excuse itself. */
export function weakerGate(paths: ResolvedWorktreeStorePaths): string[] {
  const { worktreeRoot: root, indexBaseSha, config } = paths;
  if (indexBaseSha === "WORKTREE") return [];
  const usual = usualBase(root);
  const compare = (sha: string, before: KolidConfig): string[] => {
    // From a base that is not there to the default branch: the gate sees more than before, not less.
    const isRepair = usual !== undefined && config?.baseRef === usual && !commitExists(root, before.baseRef ?? DEFAULT_BASE_REF);
    return [...weakerSettings(isRepair ? { ...before, baseRef: usual } : before, config), ...newDebt(root, sha, before, config)];
  };
  const agreed = configAt(root, indexBaseSha);
  const found = new Set(agreed === undefined ? [] : compare(indexBaseSha, agreed));

  // A `baseRef` that points at the work itself would make every comparison empty.
  const sha = usual === undefined ? undefined : tryGit(root, ["merge-base", "HEAD", usual])?.trim();
  if (sha !== undefined && sha !== indexBaseSha) {
    const before = configAt(root, sha);
    if (before !== undefined && (config === undefined || (before.baseRef ?? DEFAULT_BASE_REF) !== (config.baseRef ?? DEFAULT_BASE_REF))) {
      for (const f of compare(sha, before)) found.add(f);
    }
  }
  return [...found].sort();
}

const hashOf = (weaker: readonly string[]): string => createHash("sha256").update(weaker.join("\n")).digest("hex");

/** Whether a person approved exactly these changes on this line of work. */
export function isApproved(root: string, weaker: readonly string[]): boolean {
  try {
    const approval = JSON.parse(readFileSync(join(root, SETTINGS_APPROVAL_FILE), "utf8")) as Partial<Approval>;
    return approval.weaker === hashOf(weaker) && typeof approval.since === "string" &&
      tryGit(root, ["merge-base", "--is-ancestor", approval.since, "HEAD"]) !== undefined;
  } catch {
    return false;
  }
}

/** Keeps the file out of commits without touching a `.gitignore` that belongs to the project. */
export function excludeFromGit(root: string, file: string): void {
  const path = tryGit(root, ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"])?.trim();
  if (path === undefined) return;
  const line = `/${file}`;
  if (existsSync(path) && readFileSync(path, "utf8").split("\n").includes(line)) return;
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `\n${line}\n`);
}

export async function runSettingsCommand(args: readonly string[], cwd: string): Promise<number> {
  const [action = "show", ...rest] = args;
  if (!["show", "approve"].includes(action) || rest.length > 0) {
    process.stderr.write("Usage: kolid settings [show] | approve\n");
    return 1;
  }
  const paths = await resolveWorktreeStorePaths(cwd);
  const root = paths.worktreeRoot;
  const weaker = weakerGate(paths);
  if (weaker.length === 0) {
    process.stdout.write("[kolid settings] nothing asks for less than on the base branch.\n");
    return 0;
  }
  if (action === "approve") {
    const since = tryGit(root, ["rev-parse", "HEAD"])?.trim() ?? "";
    excludeFromGit(root, SETTINGS_APPROVAL_FILE);
    const file = join(root, SETTINGS_APPROVAL_FILE);
    mkdirSync(dirname(file), { recursive: true });
    writeFileAtomic(file, `${JSON.stringify({ weaker: hashOf(weaker), since } satisfies Approval, null, 2)}\n`);
  }
  const approved = isApproved(root, weaker);
  process.stdout.write(`[kolid settings] ${approved ? "approved here" : "waiting for a person"}:\n${weaker.map((w) => `  ${w}\n`).join("")}`);
  if (approved) process.stdout.write("  CI does not see this approval; allow it there as well.\n");
  return approved ? 0 : 1;
}
