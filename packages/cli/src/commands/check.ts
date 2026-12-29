import { readFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { resolve } from "node:path";
import { readKolidConfig, type KolidConfig } from "@kolid/harness";
import { CHECKER_TOOL_PREFIX, runCheckerPlugins } from "./checker-plugins.js";
import {
  buildCanonicalSarifLog,
  evaluateRatchet,
  parseSarifLog,
  readSarifFileIfExists,
  writeSarifFileAtomic,
  type SarifLog,
} from "@kolid/sarif";

export interface CheckToolConfig {
  name: string;
  command: string;
  enabled?: boolean | undefined;
}

export interface RunCheckOptions {
  cwd: string;
  /** Default: `sarif.baselinePath` of kolid.json, then `.kolid/baseline.sarif`. */
  baselinePath?: string | undefined;
  /** Default: `sarif.failOnSeverity` of kolid.json, then `error`. */
  failOnSeverity?: "error" | "warning" | undefined;
  ratchet: boolean;
  updateBaseline?: boolean | undefined;
  /** A person allowed weaker gate settings, for example with a label on the pull request. */
  allowSettingsChange?: boolean | undefined;
  allowPlugins?: boolean | undefined;
  inputSarifPaths?: readonly string[] | undefined;
  /**
   * Findings that need a current graph. Injected because this module is on the hook's import path,
   * which must never reach the parser.
   */
  graphFindings?: ((config: KolidConfig) => Promise<SarifLog[]>) | undefined;
  /** Explicit tools run as given; when omitted, `sarif.tools` from kolid.json run only behind the trust gate. */
  tools?: readonly CheckToolConfig[] | undefined;
}

export interface RunCheckOutcome {
  exitCode: 0 | 1;
  stdout: string;
  stderr: string;
  blockingCount: number;
  unchangedCount: number;
  shrunkCount: number;
  /** Not blocking, but a person should see it. */
  notes: string[];
}

function needsGraph(config: KolidConfig): boolean {
  return config.contracts === true || config.duplicates === true || (config.style?.architecture?.forbiddenImports?.length ?? 0) > 0;
}

function createSourceResolver(cwd: string): (relativeUri: string) => string | undefined {
  const cache = new Map<string, string | undefined>();
  return (relativeUri: string): string | undefined => {
    if (cache.has(relativeUri)) {
      return cache.get(relativeUri);
    }
    try {
      const abs = resolve(cwd, relativeUri);
      const text = readFileSync(abs, "utf8");
      cache.set(relativeUri, text);
      return text;
    } catch {
      cache.set(relativeUri, undefined);
      return undefined;
    }
  };
}

/** A linter that hangs must not hold the agent forever. */
const TOOL_TIMEOUT_MS = 600_000;

function runToolForSarif(tool: CheckToolConfig, cwd: string): SarifLog {
  let rawOutput: string;
  try {
    rawOutput = execSync(tool.command, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
      timeout: TOOL_TIMEOUT_MS,
    });
  } catch (err) {
    // Linters commonly exit 1 while still printing valid SARIF to stdout
    if (
      typeof err === "object" &&
      err !== null &&
      "stdout" in err &&
      typeof (err as { stdout?: unknown }).stdout === "string" &&
      (err as { stdout: string }).stdout.trim().length > 0
    ) {
      rawOutput = (err as { stdout: string }).stdout;
    } else {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Tool "${tool.name}" failed without SARIF output: ${msg}`);
    }
  }
  return parseSarifLog(rawOutput);
}

/**
 * Execute `kolid check [--ratchet]` across configured SARIF tools or input SARIF files.
 */
export async function runCheckCommand(options: RunCheckOptions): Promise<RunCheckOutcome> {
  const currentLogs: SarifLog[] = [];
  const config = readKolidConfig(options.cwd);
  // A given report replaces what Kolid would check itself, not how strict the gate is.
  const repoConfig = options.inputSarifPaths === undefined ? config : undefined;
  const allowPlugins = options.allowPlugins === true || process.env["KOLID_ALLOW_PLUGINS"] === "1";

  if (options.inputSarifPaths !== undefined && options.inputSarifPaths.length > 0) {
    for (const sarifPath of options.inputSarifPaths) {
      const raw = readFileSync(resolve(options.cwd, sarifPath), "utf8");
      currentLogs.push(parseSarifLog(raw));
    }
  } else {
    const configured = repoConfig?.sarif?.tools?.filter((tool) => tool.enabled !== false) ?? [];
    const tools = options.tools ?? (allowPlugins ? configured : []);
    if (options.tools === undefined && !allowPlugins && configured.length > 0) {
      // Repository-controlled shell commands share the plugin trust gate.
      process.stderr.write(
        `[kolid check] skipped ${configured.length} sarif.tools command(s) from kolid.json; ` +
          "pass --allow-plugins or set KOLID_ALLOW_PLUGINS=1 in repositories you trust.\n",
      );
    }
    for (const tool of tools) {
      if (tool.enabled === false) continue;
      currentLogs.push(runToolForSarif(tool, options.cwd));
    }
  }

  const style = repoConfig?.style;
  const checkers = allowPlugins ? repoConfig?.plugins?.filter((p) => p.type === "checker" && p.enabled !== false) : undefined;
  if (style !== undefined || checkers?.length) {
    const { auditStyle, listProjectFiles } = await import("./style-auditor.js");
    const files = listProjectFiles(options.cwd);
    if (style !== undefined) currentLogs.push(await auditStyle(options.cwd, files, style));
    if (checkers?.length) currentLogs.push(...await runCheckerPlugins(options.cwd, files, checkers));
  }

  if (repoConfig !== undefined && needsGraph(repoConfig) && options.graphFindings !== undefined) {
    currentLogs.push(...await options.graphFindings(repoConfig));
  }

  if (options.inputSarifPaths === undefined) currentLogs.push(...await auditChange(options.cwd, repoConfig));

  // Only tools that produced a run here (even an empty one) may shrink their baseline entries.
  const evaluated = new Set<string>();
  for (const log of currentLogs) {
    for (const run of log.runs) evaluated.add(toolName(run));
  }
  const checkerPrefixes = checkers?.map(({ id }) => `${CHECKER_TOOL_PREFIX}${encodeURIComponent(id)}/`);
  const gate = {
    ...options,
    baselinePath: options.baselinePath ?? config?.sarif?.baselinePath,
    failOnSeverity: options.failOnSeverity ?? config?.sarif?.failOnSeverity,
  };
  const outcome = await runCheckLogs(gate, currentLogs, (name) =>
    evaluated.has(name) || checkerPrefixes?.some((prefix) => name.startsWith(prefix)) === true,
  );
  return options.inputSarifPaths === undefined ? withGateItself(options, outcome) : outcome;
}

/** Whether the gate can see the work, and still asks for as much. Kept out of the ratchet: a baseline must not be able to accept its own growth. */
async function withGateItself(options: RunCheckOptions, outcome: RunCheckOutcome): Promise<RunCheckOutcome> {
  const [{ missingBase, resolveWorktreeStorePaths }, { isApproved, weakerGate }] = await Promise.all([import("./graph-paths.js"), import("./settings.js")]);
  const paths = await resolveWorktreeStorePaths(options.cwd);
  const problems: string[] = [];
  const missing = missingBase(paths.worktreeRoot, paths.config);
  if (missing !== undefined) problems.push(`NO BASE ${missing.why}. Fix: ${missing.fix}\n`);
  const weaker = options.allowSettingsChange === true ? [] : weakerGate(paths);
  if (weaker.length > 0 && !isApproved(paths.worktreeRoot, weaker)) {
    problems.push(...weaker.map((w) => `WEAKER GATE ${w}. Undo it, or ask the person to run: kolid settings approve\n`));
  }
  if (problems.length === 0) return outcome;
  return { ...outcome, exitCode: 1, blockingCount: outcome.blockingCount + problems.length, stderr: outcome.stderr + problems.join("") };
}

/** Findings about the change itself: how it treats the checks, and whether it stays in its scope. */
async function auditChange(cwd: string, config: KolidConfig | undefined): Promise<SarifLog[]> {
  const [{ resolveWorktreeStorePaths }, { auditStandards }, { auditScope }] = await Promise.all([import("./graph-paths.js"), import("./standards.js"), import("./scope.js")]);
  const paths = await resolveWorktreeStorePaths(cwd);
  // Without a commit to compare with there is no change to judge.
  if (paths.indexBaseSha === "WORKTREE") return [];
  const scope = auditScope(paths, config);
  return [
    ...(scope === undefined ? [] : [scope]),
    ...(config === undefined || config.standards === "off" ? [] : [auditStandards(paths, config)]),
  ];
}

function toolName(run: SarifLog["runs"][number]): string {
  return run.tool.driver.name.trim() || "unknown-tool";
}

export async function runCheckLogs(
  options: RunCheckOptions,
  currentLogs: readonly SarifLog[],
  includesTool?: (name: string) => boolean,
): Promise<RunCheckOutcome> {
  const absBaseline = resolve(options.cwd, options.baselinePath ?? ".kolid/baseline.sarif");
  const baselineLog = await readSarifFileIfExists(absBaseline);
  const scopedBaseline = includesTool === undefined || baselineLog === undefined
    ? baselineLog
    : { ...baselineLog, runs: baselineLog.runs.filter((run) => includesTool(toolName(run))) };
  const writeBaseline = (log: SarifLog) => {
    if (includesTool === undefined || baselineLog === undefined) return writeSarifFileAtomic(absBaseline, log);
    const untouched = baselineLog.runs.filter((run) => !includesTool(toolName(run)));
    return writeSarifFileAtomic(absBaseline, { ...log, runs: [...untouched, ...log.runs] });
  };

  const summary = evaluateRatchet(currentLogs, scopedBaseline, {
    failOnSeverity: options.failOnSeverity,
    sourceResolver: createSourceResolver(options.cwd),
  });

  // One-Way Ratchet auto-shrinks baseline when legacy findings disappear
  if (options.ratchet && baselineLog !== undefined && summary.baselineChanged) {
    await writeBaseline(summary.nextBaseline);
  } else if (options.updateBaseline === true) {
    const allCurrent = [
      ...summary.unchangedFindings,
      ...summary.newFindings,
    ];
    await writeBaseline(buildCanonicalSarifLog(allCurrent));
  }

  const stdoutLines: string[] = [
    `[kolid check] new=${summary.newFindings.length} blocking=${summary.blockingFindings.length} unchanged=${summary.unchangedFindings.length} shrunk=${summary.absentFindings.length}`,
  ];

  const placeOf = (f: (typeof summary.newFindings)[number]): string => {
    const line = f.result.locations?.[0]?.physicalLocation?.region?.startLine;
    return line === undefined ? f.uri : `${f.uri}:${line}`;
  };
  // Other warnings are a matter of style; these change what a green check means.
  const notes = summary.newFindings
    .filter((f) => f.toolName === "kolid-standards" && !summary.blockingFindings.includes(f))
    .map((f) => `${placeOf(f)}: ${f.result.message.text ?? ""}`);
  stdoutLines.push(...notes.map((n) => `  look at ${n}`));

  const quiet = summary.newFindings.filter((f) => f.toolName !== "kolid-standards" && !summary.blockingFindings.includes(f));
  if (quiet.length > 0) {
    const counts = new Map<string, number>();
    for (const f of quiet) counts.set(f.ruleId, (counts.get(f.ruleId) ?? 0) + 1);
    const rules = [...counts].sort(([, a], [, b]) => b - a);
    const shown = rules.slice(0, 5).map(([rule, count]) => `${rule} (${count})`).join(", ");
    const more = rules.length > 5 ? ` and ${rules.length - 5} more rule(s)` : "";
    const hint = quiet.some((f) => f.level === "warning") ? ". List: kolid check --fail-on warning" : "";
    stdoutLines.push(`  ${quiet.length} not blocking: ${shown}${more}${hint}`);
  }

  const stderrLines: string[] = [];
  for (const f of summary.blockingFindings) {
    const at = placeOf(f);
    stderrLines.push(
      `NEW [${f.level}] ${f.toolName}/${f.ruleId} at ${at} (${f.fingerprint.slice(0, 10)}): ${f.result.message.text ?? ""}`,
    );
  }

  return {
    exitCode: summary.shouldBlock ? 1 : 0,
    stdout: stdoutLines.join("\n") + "\n",
    stderr: stderrLines.length > 0 ? stderrLines.join("\n") + "\n" : "",
    blockingCount: summary.blockingFindings.length,
    unchangedCount: summary.unchangedFindings.length,
    shrunkCount: summary.absentFindings.length,
    notes,
  };
}
