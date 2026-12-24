export {
  extractNameTail,
  hashContent,
  hashPathKey,
  isBinaryBuffer,
  toCanonicalPosixPath,
} from "./hash.js";

export { DELTA_CONTROL_SCHEMA_SQL, GRAPH_VERSION, SHARED_SCHEMA_SQL } from "./schema.js";

export {
  isDamagedStore,
  isUnsafeWalMountPath,
  openReadOnlyDb,
  openWritableDb,
  readBaseStoreSha,
  readStoreMeta,
  removeStore,
  resolveCacheRoot,
  runImmediateTransaction,
} from "./sqlite-compat.js";
export type { SqliteDatabase, SqliteStatement } from "./sqlite-compat.js";

export {
  deleteFileArtifacts,
  retryUnresolvedRefs,
  upsertExtractedFile,
} from "./writer.js";
export type { ExportedSymbol, ResolveModuleFn, WriteFileRecordMeta } from "./writer.js";

export { buildBaseStore, createCommitExtractor, reconcileWorktree } from "./reconcile.js";
export type {
  ExtractedSource,
  ExtractFileFn,
  ExtractWorkers,
  IndexProgressEvent,
  IndexProgressPhase,
  ReconcileOptions,
  ReconcileReport,
} from "./reconcile.js";

export { changedLines, findMentions, listDirtyPaths, listGitTreeBlobs, listTrackedFiles, readGitBlobs } from "./git-files.js";
export type { GitTreeBlob, LineRange, Mention } from "./git-files.js";

export { UnifiedReadView } from "./read-view.js";
export type {
  DeltaChangeRow,
  StoreCoverageSummary,
  StoreStatusSummary,
  WorktreeSyncDiagnostics,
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
