import type {
  IndexedFinding,
  RatchetSummary,
  SarifLevel,
  SarifLog,
} from "./types.js";
import {
  ensureResultFingerprint,
  getResultPrimaryUri,
} from "./fingerprint.js";
import { buildCanonicalSarifLog } from "./serialize.js";

export interface EvaluateRatchetOptions {
  failOnSeverity?: "error" | "warning" | undefined;
  sourceResolver?: ((relativeUri: string) => string | undefined) | undefined;
}

const SEVERITY_RANK: Record<SarifLevel, number> = {
  error: 3,
  warning: 2,
  note: 1,
  none: 0,
};

function isBlockingLevel(
  level: SarifLevel,
  threshold: "error" | "warning",
): boolean {
  return SEVERITY_RANK[level] >= SEVERITY_RANK[threshold];
}

/**
 * Index all findings in one or more SARIF logs by composite key:
 * `toolName :: ruleId :: kolid/v1 fingerprint`
 */
export function indexSarifLogs(
  logs: readonly SarifLog[],
  sourceResolver?: (relativeUri: string) => string | undefined,
): Map<string, IndexedFinding> {
  const index = new Map<string, IndexedFinding>();

  for (const log of logs) {
    for (const run of log.runs) {
      const toolName = run.tool.driver.name.trim() || "unknown-tool";
      const results = run.results ?? [];
      for (const result of results) {
        const ruleId = result.ruleId ?? "unknown-rule";
        const level: SarifLevel = result.level ?? "warning";
        const uri = getResultPrimaryUri(result);
        const fingerprint = ensureResultFingerprint(toolName, result, sourceResolver);
        const compositeKey = `${toolName}::${ruleId}::${fingerprint}`;

        if (!index.has(compositeKey)) {
          index.set(compositeKey, {
            compositeKey,
            toolName,
            ruleId,
            level,
            uri,
            fingerprint,
            result,
          });
        }
      }
    }
  }

  return index;
}

/**
 * Evaluate current SARIF logs against the stored baseline using One-Way Ratchet semantics:
 * - `new`: present now, absent in baseline -> blocks if level >= failOnSeverity
 * - `unchanged`: present in both -> allowed (legacy debt does not block today's work)
 * - `absent`: present in baseline, gone now -> automatically shrunk out of nextBaseline
 */
export function evaluateRatchet(
  currentLogs: readonly SarifLog[],
  baselineLog: SarifLog | undefined,
  options: EvaluateRatchetOptions = {},
): RatchetSummary {
  const threshold = options.failOnSeverity ?? "error";
  const currentMap = indexSarifLogs(currentLogs, options.sourceResolver);
  const baselineMap =
    baselineLog !== undefined
      ? indexSarifLogs([baselineLog], options.sourceResolver)
      : new Map<string, IndexedFinding>();

  const newFindings: IndexedFinding[] = [];
  const blockingFindings: IndexedFinding[] = [];
  const unchangedFindings: IndexedFinding[] = [];
  const absentFindings: IndexedFinding[] = [];

  for (const [key, finding] of currentMap) {
    if (baselineMap.has(key)) {
      unchangedFindings.push(finding);
    } else {
      newFindings.push(finding);
      if (isBlockingLevel(finding.level, threshold)) {
        blockingFindings.push(finding);
      }
    }
  }

  for (const [key, baselineFinding] of baselineMap) {
    if (!currentMap.has(key)) {
      absentFindings.push(baselineFinding);
    }
  }

  // One-Way Ratchet: next baseline only keeps findings that are still unchanged
  // (never auto-adds new findings, always shrinks absent findings).
  const nextBaseline = buildCanonicalSarifLog(unchangedFindings);
  const baselineChanged = absentFindings.length > 0;

  return {
    newFindings,
    blockingFindings,
    unchangedFindings,
    absentFindings,
    nextBaseline,
    baselineChanged,
    shouldBlock: blockingFindings.length > 0,
  };
}
