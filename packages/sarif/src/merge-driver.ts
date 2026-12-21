import { readFile } from "node:fs/promises";
import type { IndexedFinding } from "./types.js";
import { indexSarifLogs } from "./ratchet.js";
import { buildCanonicalSarifLog, parseSarifLog, writeSarifFileAtomic } from "./serialize.js";

export interface MergeDriverOutcome {
  exitCode: 0 | 1;
  keptCount: number;
  ratchetedRemovedCount: number;
  unauthorizedAdditions: Array<{ key: string; side: "ours" | "theirs" | "both" }>;
  stderr: string;
}

function serializePrimaryLocation(finding: IndexedFinding): string {
  const phys = finding.result.locations?.[0]?.physicalLocation;
  const uri = phys?.artifactLocation?.uri ?? "";
  const startLine = phys?.region?.startLine ?? -1;
  return `${uri}:${startLine}`;
}

function selectCanonicalRecord(
  baseF: IndexedFinding,
  oursF: IndexedFinding,
  theirsF: IndexedFinding,
): IndexedFinding {
  const baseLoc = serializePrimaryLocation(baseF);
  const oursLoc = serializePrimaryLocation(oursF);
  const theirsLoc = serializePrimaryLocation(theirsF);
  if (oursLoc === baseLoc && theirsLoc !== baseLoc) {
    return theirsF;
  }
  return oursF;
}

/**
 * Pure 3-Way Multiset-Intersection Merge Driver (O ∩ A ∩ B) for `.kolid/baseline.sarif`.
 * - Legacy finding in O, A, and B -> KEEP the lowest of the three counts (with latest location)
 * - Occurrences removed by either A or B -> DROP (One-Way Ratchet)
 * - More occurrences in A or B than in O -> BLOCK (Exit 1, triggers Git conflict for human review)
 */
export async function runSarifBaselineMergeDriver(
  basePath: string,
  oursPath: string,
  theirsPath: string,
  repoRelPath = ".kolid/baseline.sarif",
): Promise<MergeDriverOutcome> {
  let baseRaw: string;
  let oursRaw: string;
  let theirsRaw: string;

  try {
    [baseRaw, oursRaw, theirsRaw] = await Promise.all([
      readFile(basePath, "utf8"),
      readFile(oursPath, "utf8"),
      readFile(theirsPath, "utf8"),
    ]);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      exitCode: 1,
      keptCount: 0,
      ratchetedRemovedCount: 0,
      unauthorizedAdditions: [],
      stderr: `[kolid-merge] Failed to read merge inputs: ${msg}\n`,
    };
  }

  let baseDoc;
  let oursDoc;
  let theirsDoc;
  try {
    baseDoc = parseSarifLog(baseRaw);
    oursDoc = parseSarifLog(oursRaw);
    theirsDoc = parseSarifLog(theirsRaw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      exitCode: 1,
      keptCount: 0,
      ratchetedRemovedCount: 0,
      unauthorizedAdditions: [],
      stderr: `[kolid-merge] Invalid SARIF 2.1.0 input: ${msg}\n`,
    };
  }

  const O = indexSarifLogs([baseDoc]);
  const A = indexSarifLogs([oursDoc]);
  const B = indexSarifLogs([theirsDoc]);

  const allKeys = new Set<string>([...O.keys(), ...A.keys(), ...B.keys()]);
  const mergedFindings: IndexedFinding[] = [];
  const unauthorizedAdditions: Array<{ key: string; side: "ours" | "theirs" | "both" }> = [];
  let ratchetedRemovedCount = 0;

  for (const key of allKeys) {
    const o = O.get(key) ?? [];
    const a = A.get(key) ?? [];
    const b = B.get(key) ?? [];
    const oursAdds = a.length > o.length;
    const theirsAdds = b.length > o.length;

    if (oursAdds || theirsAdds) {
      const side = oursAdds && theirsAdds ? "both" : oursAdds ? "ours" : "theirs";
      unauthorizedAdditions.push({ key, side });
      continue;
    }

    const kept = Math.min(o.length, a.length, b.length);
    for (let i = 0; i < kept; i++) {
      mergedFindings.push(selectCanonicalRecord(o[i]!, a[i]!, b[i]!));
    }
    ratchetedRemovedCount += o.length - kept;
  }

  if (unauthorizedAdditions.length > 0) {
    const lines = [
      `[kolid-merge] BLOCKED: ${unauthorizedAdditions.length} new baseline addition(s) not present in common ancestor.`,
      ...unauthorizedAdditions.slice(0, 10).map((u) => `  - [${u.side}] ${u.key}`),
      `[kolid-merge] Resolve findings or review manually before merging ${repoRelPath}.`,
    ];
    return {
      exitCode: 1,
      keptCount: mergedFindings.length,
      ratchetedRemovedCount,
      unauthorizedAdditions,
      stderr: lines.join("\n") + "\n",
    };
  }

  const mergedLog = buildCanonicalSarifLog(mergedFindings);
  await writeSarifFileAtomic(oursPath, mergedLog);

  return {
    exitCode: 0,
    keptCount: mergedFindings.length,
    ratchetedRemovedCount,
    unauthorizedAdditions: [],
    stderr: `[kolid-merge] Resolved ${repoRelPath}: kept=${mergedFindings.length}, ratcheted_removed=${ratchetedRemovedCount}\n`,
  };
}
