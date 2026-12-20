import { readFileSync } from "node:fs";
import { execSync } from "node:child_process";
import { resolve } from "node:path";
import {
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
  baselinePath: string;
  failOnSeverity?: "error" | "warning" | undefined;
  ratchet: boolean;
  updateBaseline?: boolean | undefined;
  inputSarifPaths?: readonly string[] | undefined;
  tools?: readonly CheckToolConfig[] | undefined;
}

export interface RunCheckOutcome {
  exitCode: 0 | 1;
  stdout: string;
  stderr: string;
  blockingCount: number;
  unchangedCount: number;
  shrunkCount: number;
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

function runToolForSarif(tool: CheckToolConfig, cwd: string): SarifLog {
  let rawOutput: string;
  try {
    rawOutput = execSync(tool.command, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 16 * 1024 * 1024,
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

  if (options.inputSarifPaths !== undefined && options.inputSarifPaths.length > 0) {
    for (const sarifPath of options.inputSarifPaths) {
      const raw = readFileSync(resolve(options.cwd, sarifPath), "utf8");
      currentLogs.push(parseSarifLog(raw));
    }
  } else if (options.tools !== undefined) {
    for (const tool of options.tools) {
      if (tool.enabled === false) continue;
      currentLogs.push(runToolForSarif(tool, options.cwd));
    }
  }

  const absBaseline = resolve(options.cwd, options.baselinePath);
  const baselineLog = await readSarifFileIfExists(absBaseline);

  const summary = evaluateRatchet(currentLogs, baselineLog, {
    failOnSeverity: options.failOnSeverity,
    sourceResolver: createSourceResolver(options.cwd),
  });

  // One-Way Ratchet auto-shrinks baseline when legacy findings disappear
  if (options.ratchet && baselineLog !== undefined && summary.baselineChanged) {
    await writeSarifFileAtomic(absBaseline, summary.nextBaseline);
  } else if (options.updateBaseline === true) {
    const allCurrent = [
      ...summary.unchangedFindings,
      ...summary.newFindings,
    ];
    const { buildCanonicalSarifLog } = await import("@kolid/sarif");
    await writeSarifFileAtomic(absBaseline, buildCanonicalSarifLog(allCurrent));
  }

  const stdoutLines: string[] = [
    `[kolid check] new=${summary.newFindings.length} blocking=${summary.blockingFindings.length} unchanged=${summary.unchangedFindings.length} shrunk=${summary.absentFindings.length}`,
  ];

  const stderrLines: string[] = [];
  for (const f of summary.blockingFindings) {
    stderrLines.push(
      `NEW [${f.level}] ${f.toolName}/${f.ruleId} at ${f.uri} (${f.fingerprint.slice(0, 10)}): ${f.result.message.text ?? ""}`,
    );
  }

  return {
    exitCode: summary.shouldBlock ? 1 : 0,
    stdout: stdoutLines.join("\n") + "\n",
    stderr: stderrLines.length > 0 ? stderrLines.join("\n") + "\n" : "",
    blockingCount: summary.blockingFindings.length,
    unchangedCount: summary.unchangedFindings.length,
    shrunkCount: summary.absentFindings.length,
  };
}
