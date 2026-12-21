import { lstat, readFile, rename, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { IndexedFinding, SarifLog, SarifResult, SarifRun } from "./types.js";
import { KOLID_FINGERPRINT_KEY, normalizeArtifactUri } from "./fingerprint.js";

export const SARIF_210_SCHEMA_URI =
  "https://json.schemastore.org/sarif-2.1.0.json";

function compareLex(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Validate minimal SARIF 2.1.0 structure (fail-closed).
 */
export function parseSarifLog(rawText: string): SarifLog {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid SARIF document: ${msg}`);
  }

  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("Invalid SARIF document: root must be an object");
  }

  const obj = parsed as Record<string, unknown>;
  if (obj["version"] !== "2.1.0") {
    throw new Error(
      `Unsupported SARIF version: expected "2.1.0", got ${String(obj["version"])}`,
    );
  }

  if (!Array.isArray(obj["runs"])) {
    throw new Error("Invalid SARIF document: 'runs' must be an array");
  }

  return parsed as SarifLog;
}

/**
 * Strip volatile fields (timestamps, working directories) and normalize URIs
 * so identical baselines serialize byte-for-byte identically.
 */
function stripVolatileResult(finding: IndexedFinding): SarifResult {
  const original = finding.result;
  const normalizedLocations = original.locations?.map((loc) => {
    const phys = loc.physicalLocation;
    const nextPhys =
      phys !== undefined
        ? {
            ...(phys.artifactLocation !== undefined
              ? {
                  artifactLocation: {
                    uri: normalizeArtifactUri(phys.artifactLocation.uri),
                  },
                }
              : {}),
            ...(phys.region !== undefined ? { region: phys.region } : {}),
          }
        : undefined;

    return {
      ...(nextPhys !== undefined ? { physicalLocation: nextPhys } : {}),
      ...(loc.logicalLocations !== undefined
        ? { logicalLocations: loc.logicalLocations }
        : {}),
    };
  });

  const fingerprints: Record<string, string> = {
    ...(original.partialFingerprints ?? {}),
    [KOLID_FINGERPRINT_KEY]: finding.fingerprint,
  };

  return {
    ruleId: finding.ruleId,
    level: finding.level,
    message: original.message,
    ...(normalizedLocations !== undefined ? { locations: normalizedLocations } : {}),
    partialFingerprints: fingerprints,
  };
}

/**
 * Build a deterministic, byte-stable SARIF 2.1.0 document from findings.
 */
export function buildCanonicalSarifLog(findings: readonly IndexedFinding[]): SarifLog {
  const byTool = new Map<string, IndexedFinding[]>();
  for (const finding of findings) {
    const list = byTool.get(finding.toolName);
    if (list !== undefined) {
      list.push(finding);
    } else {
      byTool.set(finding.toolName, [finding]);
    }
  }

  const sortedTools = [...byTool.keys()].sort(compareLex);
  const runs: SarifRun[] = [];

  for (const toolName of sortedTools) {
    const items = byTool.get(toolName) ?? [];
    items.sort((a, b) => {
      const byRule = compareLex(a.ruleId, b.ruleId);
      if (byRule !== 0) return byRule;
      const byUri = compareLex(a.uri, b.uri);
      if (byUri !== 0) return byUri;
      const byFingerprint = compareLex(a.fingerprint, b.fingerprint);
      if (byFingerprint !== 0) return byFingerprint;
      // Identical findings: order by position so tool output order never changes the file.
      const left = a.result.locations?.[0]?.physicalLocation?.region;
      const right = b.result.locations?.[0]?.physicalLocation?.region;
      return (left?.startLine ?? 0) - (right?.startLine ?? 0) || (left?.startColumn ?? 0) - (right?.startColumn ?? 0);
    });

    runs.push({
      tool: {
        driver: {
          name: toolName,
        },
      },
      results: items.map(stripVolatileResult),
    });
  }

  return {
    $schema: SARIF_210_SCHEMA_URI,
    version: "2.1.0",
    runs,
  };
}

export function serializeSarifLog(log: SarifLog): string {
  return JSON.stringify(log, null, 2) + "\n";
}

/**
 * Read a baseline SARIF file if it exists, or return an empty canonical log.
 */
export async function readSarifFileIfExists(filePath: string): Promise<SarifLog | undefined> {
  try {
    const raw = await readFile(filePath, "utf8");
    return parseSarifLog(raw);
  } catch (err) {
    if (
      typeof err === "object" &&
      err !== null &&
      "code" in err &&
      (err as { code?: unknown }).code === "ENOENT"
    ) {
      return undefined;
    }
    throw err;
  }
}

/**
 * Atomically write a SARIF file via temp file + rename.
 */
export async function writeSarifFileAtomic(filePath: string, log: SarifLog): Promise<void> {
  try {
    const st = await lstat(filePath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink: ${filePath}`);
    }
  } catch (err) {
    if (
      !(
        typeof err === "object" &&
        err !== null &&
        "code" in err &&
        (err as { code?: unknown }).code === "ENOENT"
      )
    ) {
      throw err;
    }
  }
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.kolid-tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmpPath, serializeSarifLog(log), "utf8");
  await rename(tmpPath, filePath);
}
