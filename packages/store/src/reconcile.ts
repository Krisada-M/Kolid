import { execFileSync } from "node:child_process";
import { readFileSync, type Stats } from "node:fs";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { DomainExtractContext, ExtractedFileResult, RepoFiles } from "@kolid/kernel/graph-types";
import { FINISH_BULK_SQL, GRAPH_VERSION } from "./schema.js";
import { commitFiles, listGitTreeBlobs, readGitBlobs, type GitTreeBlob } from "./git-files.js";
import { hashContent, isBinaryBuffer, toCanonicalPosixPath } from "./hash.js";
import {
  isDamagedStore,
  openReadOnlyDb,
  openWritableDb,
  readStoreMeta,
  removeStore,
  runImmediateTransaction,
  startBulkLoad,
  type SqliteDatabase,
} from "./sqlite-compat.js";
import {
  deleteBorrowedEdges,
  deleteFileArtifacts,
  queryExports,
  retryUnresolvedRefs,
  upsertExtractedFile,
  type ResolveModuleFn,
  type UriIds,
} from "./writer.js";

export type ExtractFileFn = (
  ctx: DomainExtractContext,
) => Promise<ExtractedFileResult | undefined>;

export interface ReconcileOptions {
  worktreeRoot: string;
  baseDbPath: string;
  deltaDbPath: string;
  baseSha: string;
  extractFile: ExtractFileFn;
  /** Lets refs that failed to resolve link once their target module appears. */
  resolveModule?: ResolveModuleFn | undefined;
  /** Prepares `resolveModule` for delta files that are linked without being parsed in this run. */
  loadResolvers?: ((relativePaths: readonly string[]) => Promise<unknown>) | undefined;
  maxFileBytes?: number | undefined;
}

export interface ReconcileReport {
  status: "fresh" | "reconciled";
  baseSha: string;
  headSha: string;
  reverted: number;
  deleted: number;
  parsed: number;
  retriedRefs: number;
  durationMs: number;
}

interface DeltaFileMeta {
  status: "added" | "modified" | "deleted";
  content_hash: string | null;
  mtime_ms: number | null;
  size_bytes: number | null;
}

function tryGitExec(cwd: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch {
    return undefined;
  }
}

function parseNullDelimitedPaths(raw: string | undefined): string[] {
  if (raw === undefined || raw.length === 0) return [];
  return raw
    .split("\u0000")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function parseGitDiffNameStatusZ(raw: string | undefined): string[] {
  if (raw === undefined || raw.length === 0) return [];
  const tokens = raw.split("\u0000").filter((t) => t.length > 0);
  const paths: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const status = tokens[i];
    if (status === undefined) break;
    if (status.startsWith("R") || status.startsWith("C")) {
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      if (oldPath !== undefined) paths.push(oldPath);
      if (newPath !== undefined) paths.push(newPath);
      i += 2;
    } else {
      const filePath = tokens[i + 1];
      if (filePath !== undefined) paths.push(filePath);
      i += 1;
    }
  }
  return paths;
}

function isSafeInsideRoot(root: string, absPath: string): boolean {
  const rel = relative(root, absPath);
  if (rel === "" || isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\");
}

function readGraphMeta(db: SqliteDatabase): Record<string, string> {
  const rows = db.prepare("SELECT key, value FROM graph_meta").all() as Array<{
    key: string;
    value: string;
  }>;
  const out: Record<string, string> = {};
  for (const r of rows) {
    out[r.key] = r.value;
  }
  return out;
}

function upsertGraphMeta(db: SqliteDatabase, key: string, value: string): void {
  db.prepare(
    "INSERT OR REPLACE INTO graph_meta(key, value) VALUES (?, ?)",
  ).run(key, value);
}

/** A hub file can have thousands of importers; past this many, `kolid index` is the better tool. */
const MAX_DEPENDENTS = 500;

function defaultExport(root: string, path: string): boolean {
  try {
    return /\bexport\s+default\b|\bmodule\.exports\s*=/.test(readFileSync(resolve(root, path), "utf8"));
  } catch {
    return true;
  }
}

/**
 * An unchanged file can link differently once a file it imports gains, loses or moves a symbol.
 * Such files are parsed again into the overlay. They are listed in `graph_meta`, not `delta_files`,
 * because nobody edited them.
 */
async function refreshDependents(
  opts: ReconcileOptions,
  root: string,
  baseDb: SqliteDatabase,
  deltaDb: SqliteDatabase,
): Promise<void> {
  const symbols = (db: SqliteDatabase, path: string): Set<string> =>
    new Set(
      db
        .prepare("SELECT DISTINCT n.symbol_uri AS uri FROM nodes n JOIN files f ON f.id = n.file_id WHERE f.relative_path = ?")
        .all(path)
        .map((r) => String(r["uri"])),
    );
  const edited = deltaDb.prepare("SELECT relative_path FROM delta_files").all().map((r) => String(r["relative_path"]));
  /** Names that came or went. */
  const names = new Set<string>();
  /** Files whose importers can change without naming any of them. */
  const unnamed = new Set<string>();
  const reshaped = edited.filter((path) => {
    const before = symbols(baseDb, path);
    const after = symbols(deltaDb, path);
    const changed = [...[...before].filter((uri) => !after.has(uri)), ...[...after].filter((uri) => !before.has(uri))];
    if (changed.length === 0) return false;
    // Imports of a file that is gone lead nowhere, and a default export goes by any name the importer likes.
    if (after.size === 0 || defaultExport(root, path)) unnamed.add(path);
    for (const uri of changed) names.add(uri.slice(Math.max(uri.lastIndexOf("."), uri.lastIndexOf("#")) + 1));
    return true;
  });

  const editedSet = new Set(edited);
  const dependents = new Set<string>();
  /** Read again whatever they mention. */
  const always = new Set<string>();
  const importersOf = [baseDb, deltaDb].map((db) =>
    db.prepare(
      `SELECT DISTINCT f.relative_path AS path, e.kind AS kind FROM edges e JOIN files f ON f.id = e.file_id
        WHERE e.target_uri = ? AND e.kind IN ('imports', 'imports_type', 'reexports', 'member_of')`,
    ),
  );
  // Files of one package see each other without importing anything.
  const groupsOf = [baseDb, deltaDb].map((db) => db.prepare("SELECT DISTINCT target_uri AS uri FROM edges WHERE source_uri = ? AND kind = 'member_of'"));
  const seen = new Set(reshaped);
  const queue = [...reshaped];
  while (queue.length > 0) {
    const from = queue.pop() as string;
    const target = `file://${from}`;
    const targets = [target, ...groupsOf.flatMap((q) => q.all(target)).map((r) => String(r["uri"]))];
    for (const row of importersOf.flatMap((q) => targets.flatMap((uri) => q.all(uri).map((r): Record<string, unknown> => ({ ...r, direct: uri === target }))))) {
      const path = String(row["path"]);
      if (!editedSet.has(path)) dependents.add(path);
      // A barrel passes the change on to whoever imports the barrel.
      if (row["kind"] === "reexports" || (row["direct"] === true && unnamed.has(from))) always.add(path);
      if (row["kind"] === "reexports" && unnamed.has(from)) unnamed.add(path);
      if (row["kind"] === "reexports" && !seen.has(path)) {
        seen.add(path);
        queue.push(path);
      }
    }
  }

  const parsed: Array<{ extracted: ExtractedFileResult; hash: string; size: number }> = [];
  for (const path of dependents) {
    if (parsed.length >= MAX_DEPENDENTS) break;
    let buf: Buffer;
    try {
      buf = await readFile(resolve(root, path));
    } catch {
      continue;
    }
    const sourceText = buf.toString("utf8");
    // Links are found by name, so a file that has none of the names keeps the ones it has.
    if (!always.has(path) && ![...names].some((name) => sourceText.includes(name))) continue;
    const extracted = await opts.extractFile({ repoRoot: root, relativePath: path, sourceText, sizeBytes: buf.length });
    if (extracted !== undefined) parsed.push({ extracted, hash: hashContent(buf), size: buf.length });
  }

  const before = JSON.parse(readGraphMeta(deltaDb)["dependents"] ?? "[]") as string[];
  if (before.length === 0 && parsed.length === 0) return;
  runImmediateTransaction(deltaDb, () => {
    for (const path of before) {
      if (editedSet.has(path)) continue;
      deleteFileArtifacts(deltaDb, path);
      deltaDb.prepare("DELETE FROM tombstones WHERE relative_path = ?").run(path);
    }
    const nowMs = Date.now();
    for (const { extracted, hash, size } of parsed) {
      upsertExtractedFile(deltaDb, extracted, { contentHash: hash, mtimeMs: 0, sizeBytes: size, nowMs });
      deltaDb
        .prepare("INSERT OR REPLACE INTO tombstones(relative_path, reason, updated_at_ms) VALUES (?, 'modified', ?)")
        .run(extracted.relativePath, nowMs);
    }
    upsertGraphMeta(deltaDb, "dependents", JSON.stringify(parsed.map((p) => p.extracted.relativePath)));
  });
}

/**
 * 4-Case Incremental Reconcile for Multi-Branch & Worktree Delta Overlays:
 * 1. Deleted -> tombstone('deleted')
 * 2. Reverted to Base (diskHash === baseHash) -> Zero-Parse Cleanup
 * 3. Fresh in Delta ((mtime, size) or content_hash match) -> Skip
 * 4. Dirty / Changed -> Parse outside transaction, commit with BEGIN IMMEDIATE
 */
export async function reconcileWorktree(opts: ReconcileOptions): Promise<ReconcileReport> {
  try {
    return await reconcileOnce(opts);
  } catch (error) {
    if (!isDamagedStore(error)) throw error;
    // The overlay is rebuilt from the worktree. If the base is the damaged one, this fails again.
    removeStore(opts.deltaDbPath);
    return reconcileOnce(opts);
  }
}

async function reconcileOnce(opts: ReconcileOptions): Promise<ReconcileReport> {
  const startMs = performance.now();
  const root = await realpath(resolve(opts.worktreeRoot));
  const maxFileBytes = opts.maxFileBytes ?? 2 * 1024 * 1024;

  const headSha = tryGitExec(root, ["rev-parse", "HEAD"])?.trim() ?? "WORKTREE";

  // Opened first: when the base cannot be read, nothing else is left open.
  const baseDb = openReadOnlyDb(opts.baseDbPath);
  let deltaDb: SqliteDatabase;
  try {
    deltaDb = openWritableDb(opts.deltaDbPath, true);
  } catch (error) {
    baseDb.close();
    throw error;
  }

  try {
    const meta = readGraphMeta(deltaDb);
    // The SHA recorded inside the Base Store describes its content; trust it over the caller's guess.
    const baseMeta = readStoreMeta(baseDb);
    const baseSha = baseMeta["base_sha"] ?? opts.baseSha;
    const baseBuildId = baseMeta["build_id"] ?? "";
    const baseSwitched =
      meta["base_sha"] !== baseSha || (meta["base_build_id"] ?? "") !== baseBuildId;

    const diffRaw =
      baseSha !== "WORKTREE"
        ? tryGitExec(root, ["diff", "--name-status", "-z", baseSha])
        : undefined;
    const untrackedRaw = tryGitExec(root, [
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
    ]);

    // An unchanged file is normally not parsed again, so rows from another extractor must go.
    if (meta["graph_version"] !== GRAPH_VERSION && meta["base_sha"] !== undefined) {
      runImmediateTransaction(deltaDb, () => {
        for (const row of deltaDb.prepare("SELECT relative_path FROM files").all()) {
          deleteFileArtifacts(deltaDb, String(row["relative_path"]));
        }
        deltaDb.exec("DELETE FROM tombstones; DELETE FROM delta_files;");
      });
    }

    const deltaRows = deltaDb
      .prepare(
        "SELECT relative_path, status, content_hash, mtime_ms, size_bytes FROM delta_files",
      )
      .all() as unknown as Array<DeltaFileMeta & { relative_path: string }>;

    const deltaMap = new Map<string, DeltaFileMeta>();
    for (const row of deltaRows) {
      deltaMap.set(row.relative_path, {
        status: row.status,
        content_hash: row.content_hash,
        mtime_ms: row.mtime_ms,
        size_bytes: row.size_bytes,
      });
    }

    const candidatePaths = new Set<string>([
      ...parseGitDiffNameStatusZ(diffRaw),
      ...parseNullDelimitedPaths(untrackedRaw),
      ...deltaMap.keys(),
    ]);

    if (!baseSwitched && meta["graph_version"] === GRAPH_VERSION && candidatePaths.size === 0 && meta["head_sha"] === headSha) {
      return {
        status: "fresh",
        baseSha,
        headSha,
        reverted: 0,
        deleted: 0,
        parsed: 0,
        retriedRefs: 0,
        durationMs: performance.now() - startMs,
      };
    }

    // Load base content hashes for candidate paths
    const baseHashMap = new Map<string, string>();
    const baseStmt = baseDb.prepare(
      "SELECT content_hash FROM files WHERE relative_path = ?",
    );
    for (const rawPath of candidatePaths) {
      const norm = toCanonicalPosixPath(rawPath);
      const row = baseStmt.get(norm) as { content_hash?: string } | undefined;
      if (row?.content_hash !== undefined) {
        baseHashMap.set(norm, row.content_hash);
      }
    }

    const toDeleteFromDelta: string[] = [];
    const toMarkDeletedInBase: string[] = [];
    /** Unchanged delta files whose added/modified status must be recomputed against a new base. */
    const toRebase: Array<{ path: string; inBase: boolean }> = [];
    const toParse: Array<{
      path: string;
      absPath: string;
      sourceText: string;
      diskHash: string;
      mtimeMs: number;
      sizeBytes: number;
      inBase: boolean;
    }> = [];

    for (const rawPath of candidatePaths) {
      const normalized = toCanonicalPosixPath(rawPath);
      const absPath = resolve(root, normalized);
      if (!isSafeInsideRoot(root, absPath)) continue;

      let stat: Stats | undefined;
      try {
        stat = await lstat(absPath);
      } catch {
        stat = undefined;
      }
      if (stat !== undefined && stat.isFile()) {
        try {
          const realFile = await realpath(absPath);
          if (!isSafeInsideRoot(root, realFile)) continue;
        } catch {
          continue;
        }
      }

      const baseHash = baseHashMap.get(normalized);
      const deltaMeta = deltaMap.get(normalized);

      // Case 1 & 1b: File absent on disk
      if (stat === undefined || !stat.isFile()) {
        if (baseHash !== undefined) {
          if (deltaMeta?.status !== "deleted") {
            toMarkDeletedInBase.push(normalized);
          }
        } else if (deltaMeta !== undefined) {
          toDeleteFromDelta.push(normalized);
        }
        continue;
      }

      if (stat.size > maxFileBytes) continue;

      const mtimeMs = Math.trunc(stat.mtimeMs);
      // Case 3a: Fast stat skip
      if (
        !baseSwitched &&
        deltaMeta !== undefined &&
        deltaMeta.status !== "deleted" &&
        deltaMeta.mtime_ms === mtimeMs &&
        deltaMeta.size_bytes === stat.size
      ) {
        continue;
      }

      const buf = await readFile(absPath);
      if (isBinaryBuffer(buf)) continue;
      const diskHash = hashContent(buf);

      // Case 2: Reverted to Base -> Zero-Parse Cleanup
      if (baseHash !== undefined && diskHash === baseHash) {
        if (deltaMeta !== undefined) {
          toDeleteFromDelta.push(normalized);
        }
        continue;
      }

      // Case 3b: Content hash unchanged in delta
      if (
        deltaMeta !== undefined &&
        deltaMeta.status !== "deleted" &&
        deltaMeta.content_hash === diskHash
      ) {
        if (baseSwitched) toRebase.push({ path: normalized, inBase: baseHash !== undefined });
        continue;
      }

      toParse.push({
        path: normalized,
        absPath,
        sourceText: buf.toString("utf8"),
        diskHash,
        mtimeMs,
        sizeBytes: stat.size,
        inBase: baseHash !== undefined,
      });
    }

    // Parse outside SQLite write lock
    const parsedItems: Array<{
      item: (typeof toParse)[number];
      extracted: ExtractedFileResult;
    }> = [];

    for (const item of toParse) {
      const extracted = await opts.extractFile({
        repoRoot: root,
        relativePath: item.path,
        sourceText: item.sourceText,
        sizeBytes: item.sizeBytes,
      });
      if (extracted !== undefined) {
        parsedItems.push({ item, extracted });
      }
    }

    // Edges from base callers into delta files are derived data: rebuilt whenever anything moved.
    const changed =
      baseSwitched || parsedItems.length > 0 || toDeleteFromDelta.length > 0 || toMarkDeletedInBase.length > 0;
    if (changed) await opts.loadResolvers?.([...deltaMap.keys()]);

    const nowMs = Date.now();
    let retriedRefs = 0;

    /** A delta file hides its Base Store rows only when the base has that path. */
    const writeTombstone = (relPath: string, inBase: boolean): void => {
      if (inBase) {
        deltaDb
          .prepare(
            "INSERT OR REPLACE INTO tombstones(relative_path, reason, updated_at_ms) VALUES (?, 'modified', ?)",
          )
          .run(relPath, nowMs);
      } else {
        deltaDb.prepare("DELETE FROM tombstones WHERE relative_path = ?").run(relPath);
      }
    };

    runImmediateTransaction(deltaDb, () => {
      // Drop them before re-parsing: a stale one would also shadow the caller's own identical edge.
      if (changed) {
        deleteBorrowedEdges(deltaDb);
      }

      for (const { path, inBase } of toRebase) {
        writeTombstone(path, inBase);
        deltaDb
          .prepare("UPDATE delta_files SET status = ?, updated_at_ms = ? WHERE relative_path = ?")
          .run(inBase ? "modified" : "added", nowMs, path);
      }

      for (const relPath of toDeleteFromDelta) {
        deleteFileArtifacts(deltaDb, relPath);
        deltaDb.prepare("DELETE FROM tombstones WHERE relative_path = ?").run(relPath);
        deltaDb.prepare("DELETE FROM delta_files WHERE relative_path = ?").run(relPath);
      }

      for (const relPath of toMarkDeletedInBase) {
        deleteFileArtifacts(deltaDb, relPath);
        deltaDb
          .prepare(
            "INSERT OR REPLACE INTO tombstones(relative_path, reason, updated_at_ms) VALUES (?, 'deleted', ?)",
          )
          .run(relPath, nowMs);
        deltaDb
          .prepare(
            "INSERT OR REPLACE INTO delta_files(relative_path, status, content_hash, mtime_ms, size_bytes, updated_at_ms) VALUES (?, 'deleted', NULL, NULL, NULL, ?)",
          )
          .run(relPath, nowMs);
      }

      for (const { item, extracted } of parsedItems) {
        const fileId = upsertExtractedFile(deltaDb, extracted, {
          contentHash: item.diskHash,
          mtimeMs: item.mtimeMs,
          sizeBytes: item.sizeBytes,
          nowMs,
        });

        retriedRefs += retryUnresolvedRefs(
          deltaDb,
          queryExports(deltaDb, "WHERE fileId = ?", fileId),
          root,
          opts.resolveModule,
        );

        writeTombstone(item.path, item.inBase);

        deltaDb
          .prepare(
            `INSERT OR REPLACE INTO delta_files(relative_path, status, content_hash, mtime_ms, size_bytes, updated_at_ms)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            item.path,
            item.inBase ? "modified" : "added",
            item.diskHash,
            item.mtimeMs,
            item.sizeBytes,
            nowMs,
          );
      }

      // Base refs are matched against every delta node, parsed now or earlier, once all writes are in.
      if (changed) {
        const hidden = new Set(
          deltaDb.prepare("SELECT relative_path FROM tombstones").all().map((r) => String(r["relative_path"])),
        );
        retriedRefs += retryUnresolvedRefs(deltaDb, queryExports(deltaDb), root, opts.resolveModule, {
          db: baseDb,
          hidden,
        });

        // The other direction: delta callers whose target is now visible in the base.
        const wanted = deltaDb.prepare("SELECT DISTINCT name_tail FROM unresolved_refs").all().map((r) => r["name_tail"]);
        const inBase = queryExports(baseDb, "WHERE name IN (SELECT value FROM json_each(?))", JSON.stringify(wanted));
        retriedRefs += retryUnresolvedRefs(
          deltaDb,
          inBase.filter((symbol) => !hidden.has(symbol.filePath)),
          root,
          opts.resolveModule,
        );
      }

      upsertGraphMeta(deltaDb, "graph_version", GRAPH_VERSION);
      upsertGraphMeta(deltaDb, "base_sha", baseSha);
      upsertGraphMeta(deltaDb, "base_build_id", baseBuildId);
      upsertGraphMeta(deltaDb, "head_sha", headSha);
      upsertGraphMeta(deltaDb, "last_reconcile_ms", String(nowMs));
    });

    if (changed) await refreshDependents(opts, root, baseDb, deltaDb);

    return {
      status: "reconciled",
      baseSha,
      headSha,
      reverted: toDeleteFromDelta.length,
      deleted: toMarkDeletedInBase.length,
      parsed: parsedItems.length,
      retriedRefs,
      durationMs: performance.now() - startMs,
    };
  } finally {
    baseDb.close();
    deltaDb.close();
  }
}


export type IndexProgressPhase = "discover" | "extract" | "commit" | "done";

export interface IndexProgressEvent {
  phase: IndexProgressPhase;
  completed: number;
  total: number;
  currentPath?: string | undefined;
  domainId?: string | undefined;
  indexedFiles?: number | undefined;
  failedFiles?: number | undefined;
  nodesCount?: number | undefined;
  edgesCount?: number | undefined;
}

interface BaseSourceFile {
  relPath: string;
  sizeBytes: number;
  mtimeMs: number;
  /** Git blob id when the content comes from the object store. */
  oid?: string | undefined;
}

/** What reading one file gave; undefined when it is too large, binary or of no known kind. */
export interface ExtractedSource {
  extracted: ExtractedFileResult;
  contentHash: string;
  sizeBytes: number;
}

export type ExtractSourcesFn = (sources: readonly GitTreeBlob[]) => Promise<Array<ExtractedSource | undefined>>;

async function extractBuffer(
  root: string,
  relativePath: string,
  buf: Buffer | undefined,
  extractFile: ExtractFileFn,
  files: RepoFiles | undefined,
): Promise<ExtractedSource | undefined> {
  if (buf === undefined || isBinaryBuffer(buf)) return undefined;
  const extracted = await extractFile({ repoRoot: root, relativePath, sourceText: buf.toString("utf8"), sizeBytes: buf.length, files });
  return extracted === undefined ? undefined : { extracted, contentHash: hashContent(buf), sizeBytes: buf.length };
}

/** Reads files of one commit; `blobs` is everything in it. Keeps what it learns for the next call. */
export function createCommitExtractor(root: string, blobs: readonly GitTreeBlob[], extractFile: ExtractFileFn): ExtractSourcesFn {
  const files = commitFiles(root, blobs);
  return async (sources) => {
    const contents = await readGitBlobs(root, sources.map((s) => s.oid));
    const out: Array<ExtractedSource | undefined> = [];
    for (const { path, oid } of sources) out.push(await extractBuffer(root, path, contents.get(oid), extractFile, files));
    return out;
  };
}

/** Threads that read files of one commit. */
export interface ExtractWorkers {
  size: number;
  extract: ExtractSourcesFn;
  close(): Promise<void>;
}

/** Files handed out at a time: enough to share what neighbours have in common, few enough to keep every worker busy. */
const CHUNK_FILES = 64;

/**
 * Full build of a Base Store (used by `kolid index`).
 *
 * With a committed `baseSha`, files and contents come from the Git object store at that
 * commit, so uncommitted edits and untracked files never leak into `base-<sha>.db`; they
 * belong to the Worktree Delta Overlay. Without one (non-Git directory or no commit yet),
 * the store is built from the files on disk.
 */
export async function buildBaseStore(options: {
  repoRoot: string;
  baseDbPath: string;
  extractFile: ExtractFileFn;
  resolveModule?: ResolveModuleFn | undefined;
  baseSha?: string | undefined;
  meta?: Readonly<Record<string, string>> | undefined;
  ignoreDirs?: readonly string[] | undefined;
  maxFileBytes?: number | undefined;
  onProgress?: ((event: IndexProgressEvent) => void) | undefined;
  /** Whether any pack reads this path; content of the others is not fetched. */
  handles?: ((relativePath: string) => boolean) | undefined;
  /** Threads for `count` files of a commit, or undefined to read them here. */
  startWorkers?: ((count: number, blobs: readonly GitTreeBlob[]) => ExtractWorkers | undefined) | undefined;
  /** Loads what `resolveModule` needs, since workers did the reading. */
  loadResolvers?: ((relativePaths: readonly string[]) => Promise<void>) | undefined;
}): Promise<{ indexedFiles: number; failedFiles: number; retriedRefs: number }> {
  const root = resolve(options.repoRoot);
  const maxFileBytes = options.maxFileBytes ?? 2 * 1024 * 1024;
  const ignoreSet = new Set(
    options.ignoreDirs ?? [
      ".git",
      "node_modules",
      "dist",
      "target",
      ".kolid",
      ".next",
      "coverage",
    ],
  );
  const fromGit = options.baseSha !== undefined && options.baseSha !== "WORKTREE";

  const emitProgress = options.onProgress;
  emitProgress?.({ phase: "discover", completed: 0, total: 0 });

  const sources: BaseSourceFile[] = [];
  /** What a commit build may consult besides the file being parsed; disk builds leave it unset. */
  let files: RepoFiles | undefined;
  let blobs: GitTreeBlob[] | undefined;
  if (fromGit) {
    blobs = listGitTreeBlobs(root, options.baseSha!);
    if (blobs === undefined) {
      throw new Error(`Cannot read Git tree for base ${options.baseSha!} in ${root}`);
    }
    files = commitFiles(root, blobs);
    for (const blob of blobs) {
      if (blob.path.split("/").some((segment) => ignoreSet.has(segment))) continue;
      if (options.handles?.(blob.path) === false || blob.sizeBytes > maxFileBytes) continue;
      sources.push({ relPath: blob.path, sizeBytes: blob.sizeBytes, mtimeMs: 0, oid: blob.oid });
    }
  } else {
    async function walk(dir: string): Promise<void> {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (ignoreSet.has(entry.name)) continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
        } else if (entry.isFile()) {
          const stat = await lstat(full);
          sources.push({
            relPath: toCanonicalPosixPath(relative(root, full)),
            sizeBytes: stat.size,
            mtimeMs: Math.trunc(stat.mtimeMs),
          });
          if (sources.length % 20 === 0) {
            emitProgress?.({ phase: "discover", completed: sources.length, total: sources.length });
          }
        }
      }
    }
    await walk(root);
  }
  emitProgress?.({ phase: "discover", completed: sources.length, total: sources.length });

  let totalNodes = 0;
  let totalEdges = 0;
  const totalFiles = sources.length;
  const results: Array<ExtractedSource | undefined> = new Array<undefined>(totalFiles);
  let completed = 0;
  let indexed = 0;
  const done = (at: number, item: ExtractedSource | undefined): void => {
    results[at] = item;
    completed++;
    if (item !== undefined) {
      indexed++;
      totalNodes += item.extracted.nodes.length;
      totalEdges += item.extracted.edges.length;
    }
    emitProgress?.({
      phase: "extract",
      completed,
      total: totalFiles,
      currentPath: sources[at]?.relPath,
      domainId: item?.extracted.domainId,
      indexedFiles: indexed,
      nodesCount: totalNodes,
      edgesCount: totalEdges,
    });
  };
  if (blobs !== undefined) {
    const workers = options.startWorkers?.(totalFiles, blobs);
    const extract = workers?.extract ?? createCommitExtractor(root, blobs, options.extractFile);
    let next = 0;
    const work = async (): Promise<void> => {
      while (next < totalFiles) {
        const start = next;
        next += CHUNK_FILES;
        const chunk = sources.slice(start, next).map((s) => ({ path: s.relPath, oid: s.oid!, sizeBytes: s.sizeBytes }));
        (await extract(chunk)).forEach((item, i) => done(start + i, item));
      }
    };
    try {
      await Promise.all(Array.from({ length: workers?.size ?? 1 }, work));
    } finally {
      await workers?.close();
    }
  } else {
    for (const [at, source] of sources.entries()) {
      const buf = source.sizeBytes > maxFileBytes ? undefined : await readFile(resolve(root, source.relPath));
      done(at, await extractBuffer(root, source.relPath, buf, options.extractFile, undefined));
    }
  }
  const extractedList = results.flatMap((item, at) => (item === undefined ? [] : [{ ...item, mtimeMs: sources[at]!.mtimeMs }]));
  await options.loadResolvers?.(extractedList.filter((e) => e.extracted.unresolvedRefs.length > 0).map((e) => e.extracted.relativePath));

  emitProgress?.({
    phase: "commit",
    completed: extractedList.length,
    total: extractedList.length,
    indexedFiles: extractedList.length,
    nodesCount: totalNodes,
    edgesCount: totalEdges,
  });

  const write = (): { indexedFiles: number; failedFiles: number; retriedRefs: number } => {
    const db = openWritableDb(options.baseDbPath, false);
    try {
      const nowMs = Date.now();
      let failedFiles = 0;
      let retriedRefs = 0;

      runImmediateTransaction(db, () => {
        // A rebuild replaces the snapshot as a whole.
        startBulkLoad(db);
        const ids: UriIds = new Map();
        for (const entry of extractedList) {
          if (entry.extracted.parseStatus === "failed") failedFiles++;
          upsertExtractedFile(
            db,
            entry.extracted,
            { contentHash: entry.contentHash, mtimeMs: entry.mtimeMs, sizeBytes: entry.sizeBytes, nowMs },
            ids,
          );
        }
        db.exec(FINISH_BULK_SQL);
        retriedRefs = retryUnresolvedRefs(
          db,
          queryExports(db),
          root,
          options.resolveModule && ((ctx) => options.resolveModule!({ ...ctx, files })),
        );

        const upsertMeta = db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)");
        if (options.baseSha !== undefined) upsertMeta.run("base_sha", options.baseSha);
        upsertMeta.run("base_source", fromGit ? "git" : "worktree");
        upsertMeta.run("build_id", String(nowMs));
        upsertMeta.run("graph_version", GRAPH_VERSION);
        for (const [key, value] of Object.entries(options.meta ?? {})) {
          upsertMeta.run(key, value);
        }
      });

      emitProgress?.({
        phase: "done",
        completed: extractedList.length,
        total: extractedList.length,
        indexedFiles: extractedList.length,
        failedFiles,
        nodesCount: totalNodes,
        edgesCount: totalEdges,
      });

      return {
        indexedFiles: extractedList.length,
        failedFiles,
        retriedRefs,
      };
    } finally {
      db.close();
    }
  };
  try {
    return write();
  } catch (error) {
    if (!isDamagedStore(error)) throw error;
    removeStore(options.baseDbPath);
    return write();
  }
}
