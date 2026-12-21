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
 * `toolName :: ruleId :: kolid/v1 fingerprint`. Identical findings share a key, so each key
 * holds every occurrence; runs that report the same key overlap rather than add up.
 */
export function indexSarifLogs(
  logs: readonly SarifLog[],
  sourceResolver?: (relativeUri: string) => string | undefined,
): Map<string, IndexedFinding[]> {
  const index = new Map<string, IndexedFinding[]>();

  for (const log of logs) {
    for (const run of log.runs) {
      const toolName = run.tool.driver.name.trim() || "unknown-tool";
      const results = run.results ?? [];
      const inRun = new Map<string, IndexedFinding[]>();
      for (const result of results) {
        const ruleId = result.ruleId ?? "unknown-rule";
        const level: SarifLevel = result.level ?? "warning";
        const uri = getResultPrimaryUri(result);
        const fingerprint = ensureResultFingerprint(toolName, result, sourceResolver);
        const compositeKey = `${toolName}::${ruleId}::${fingerprint}`;

        const occurrences = inRun.get(compositeKey) ?? [];
        occurrences.push({ compositeKey, toolName, ruleId, level, uri, fingerprint, result });
        inRun.set(compositeKey, occurrences);
      }
      for (const [key, occurrences] of inRun) {
        if (occurrences.length > (index.get(key)?.length ?? 0)) index.set(key, occurrences);
      }
    }
  }

  return index;
}

/**
 * Evaluate current SARIF logs against the stored baseline using One-Way Ratchet semantics,
 * comparing how often each finding occurs:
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
      : new Map<string, IndexedFinding[]>();

  const newFindings: IndexedFinding[] = [];
  const blockingFindings: IndexedFinding[] = [];
  const unchangedFindings: IndexedFinding[] = [];
  const absentFindings: IndexedFinding[] = [];

  for (const [key, findings] of currentMap) {
    const known = baselineMap.get(key)?.length ?? 0;
    unchangedFindings.push(...findings.slice(0, known));
    for (const finding of findings.slice(known)) {
      newFindings.push(finding);
      if (isBlockingLevel(finding.level, threshold)) {
        blockingFindings.push(finding);
      }
    }
  }

  for (const [key, baselineFindings] of baselineMap) {
    absentFindings.push(...baselineFindings.slice(currentMap.get(key)?.length ?? 0));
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
