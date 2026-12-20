export {
  extractNameTail,
  hashContent,
  hashPathKey,
  splitIdentifierSegments,
  toCanonicalPosixPath,
} from "./hash.js";

export { DELTA_CONTROL_SCHEMA_SQL, SHARED_SCHEMA_SQL } from "./schema.js";

export {
  isUnsafeWalMountPath,
  openReadOnlyDb,
  openWritableDb,
  resolveCacheRoot,
  runImmediateTransaction,
} from "./sqlite-compat.js";
export type { SqliteDatabase, SqliteStatement } from "./sqlite-compat.js";

export {
  deleteFileArtifacts,
  retryUnresolvedRefsForNodes,
  upsertExtractedFile,
} from "./writer.js";
export type { WriteFileRecordMeta } from "./writer.js";

export { buildBaseStore, reconcileWorktree } from "./reconcile.js";
export type {
  ExtractFileFn,
  IndexProgressEvent,
  IndexProgressPhase,
  ReconcileOptions,
  ReconcileReport,
} from "./reconcile.js";

export { UnifiedReadView } from "./read-view.js";
export type {
  StoreStatusSummary,
  StoredEdgeRow,
  StoredNodeRow,
} from "./read-view.js";

export {
  isShallowRepository,
  pruneBaseSnapshotsLru,
  pruneStaleWorktreeDeltas,
  resolveMergeBaseSha,
  selectNearestBaseSnapshot,
} from "./base-manager.js";
export type { PruneReport, SelectedBaseSnapshot } from "./base-manager.js";
