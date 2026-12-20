export type {
  IndexedFinding,
  RatchetSummary,
  SarifArtifactLocation,
  SarifBaselineState,
  SarifLevel,
  SarifLocation,
  SarifLog,
  SarifLogicalLocation,
  SarifMessage,
  SarifPhysicalLocation,
  SarifRegion,
  SarifResult,
  SarifRun,
  SarifToolDriver,
} from "./types.js";

export {
  KOLID_FINGERPRINT_KEY,
  computeKolidFingerprint,
  ensureResultFingerprint,
  extractSnippetFromSource,
  getResultEnclosingSymbol,
  getResultPrimaryUri,
  normalizeArtifactUri,
  normalizeSnippet,
} from "./fingerprint.js";
export type { FingerprintContext } from "./fingerprint.js";

export {
  SARIF_210_SCHEMA_URI,
  buildCanonicalSarifLog,
  parseSarifLog,
  readSarifFileIfExists,
  serializeSarifLog,
  writeSarifFileAtomic,
} from "./serialize.js";

export { evaluateRatchet, indexSarifLogs } from "./ratchet.js";
export type { EvaluateRatchetOptions } from "./ratchet.js";

export { runSarifBaselineMergeDriver } from "./merge-driver.js";
export type { MergeDriverOutcome } from "./merge-driver.js";
