import { execFileSync } from "node:child_process";
import type { Stats } from "node:fs";
import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { DomainExtractContext, ExtractedFileResult } from "@kolid/kernel/graph-types";
import { hashContent, toCanonicalPosixPath } from "./hash.js";
import {
  openReadOnlyDb,
  openWritableDb,
  runImmediateTransaction,
  type SqliteDatabase,
} from "./sqlite-compat.js";
import {
  deleteFileArtifacts,
  retryUnresolvedRefsForNodes,
  upsertExtractedFile,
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

function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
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

/**
 * 4-Case Incremental Reconcile for Multi-Branch & Worktree Delta Overlays:
 * 1. Deleted -> tombstone('deleted')
 * 2. Reverted to Base (diskHash === baseHash) -> Zero-Parse Cleanup
 * 3. Fresh in Delta ((mtime, size) or content_hash match) -> Skip
 * 4. Dirty / Changed -> Parse outside transaction, commit with BEGIN IMMEDIATE
 */
export async function reconcileWorktree(
  opts: ReconcileOptions,
): Promise<ReconcileReport> {
  const startMs = performance.now();
  const root = await realpath(resolve(opts.worktreeRoot));
  const maxFileBytes = opts.maxFileBytes ?? 2 * 1024 * 1024;

  const headSha = tryGitExec(root, ["rev-parse", "HEAD"])?.trim() ?? "WORKTREE";

  const deltaDb = openWritableDb(opts.deltaDbPath, true);
  const baseDb = openReadOnlyDb(opts.baseDbPath);

  try {
    const meta = readGraphMeta(deltaDb);
    const baseSwitched = meta["base_sha"] !== opts.baseSha;

    const diffRaw =
      opts.baseSha !== "WORKTREE"
        ? tryGitExec(root, ["diff", "--name-status", "-z", opts.baseSha])
        : undefined;
    const untrackedRaw = tryGitExec(root, [
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
    ]);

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

    if (!baseSwitched && candidatePaths.size === 0 && meta["head_sha"] === headSha) {
      return {
        status: "fresh",
        baseSha: opts.baseSha,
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

    const nowMs = Date.now();
    let retriedRefs = 0;

    runImmediateTransaction(deltaDb, () => {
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

        retriedRefs += retryUnresolvedRefsForNodes(
          deltaDb,
          extracted.nodes,
          fileId,
          [baseDb],
        );

        if (item.inBase) {
          deltaDb
            .prepare(
              "INSERT OR REPLACE INTO tombstones(relative_path, reason, updated_at_ms) VALUES (?, 'modified', ?)",
            )
            .run(item.path, nowMs);
        } else {
          deltaDb.prepare("DELETE FROM tombstones WHERE relative_path = ?").run(item.path);
        }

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

      upsertGraphMeta(deltaDb, "base_sha", opts.baseSha);
      upsertGraphMeta(deltaDb, "head_sha", headSha);
      upsertGraphMeta(deltaDb, "last_reconcile_ms", String(nowMs));
    });

    return {
      status: "reconciled",
      baseSha: opts.baseSha,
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

/**
 * Full build of a Base Store from disk files (used by `kolid index`).
 */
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

export async function buildBaseStore(options: {
  repoRoot: string;
  baseDbPath: string;
  extractFile: ExtractFileFn;
  ignoreDirs?: readonly string[] | undefined;
  maxFileBytes?: number | undefined;
  onProgress?: ((event: IndexProgressEvent) => void) | undefined;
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

  const emitProgress = options.onProgress;
  emitProgress?.({ phase: "discover", completed: 0, total: 0 });

  const filePaths: string[] = [];
  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (ignoreSet.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        filePaths.push(toCanonicalPosixPath(relative(root, full)));
        if (filePaths.length % 20 === 0) {
          emitProgress?.({
            phase: "discover",
            completed: filePaths.length,
            total: filePaths.length,
          });
        }
      }
    }
  }
  await walk(root);
  emitProgress?.({
    phase: "discover",
    completed: filePaths.length,
    total: filePaths.length,
  });

  const extractedList: Array<{
    extracted: ExtractedFileResult;
    contentHash: string;
    mtimeMs: number;
    sizeBytes: number;
  }> = [];

  let totalNodes = 0;
  let totalEdges = 0;
  const totalFiles = filePaths.length;
  const BATCH_SIZE = 16;

  for (let batchStart = 0; batchStart < totalFiles; batchStart += BATCH_SIZE) {
    const batch = filePaths.slice(batchStart, batchStart + BATCH_SIZE);
    const batchResults = await Promise.all(
      batch.map(async (relPath) => {
        const absPath = resolve(root, relPath);
        const stat = await lstat(absPath);
        if (!stat.isFile() || stat.size > maxFileBytes) {
          return { relPath, item: undefined };
        }
        const buf = await readFile(absPath);
        if (isBinaryBuffer(buf)) {
          return { relPath, item: undefined };
        }
        const extracted = await options.extractFile({
          repoRoot: root,
          relativePath: relPath,
          sourceText: buf.toString("utf8"),
          sizeBytes: stat.size,
        });
        if (extracted === undefined) {
          return { relPath, item: undefined };
        }
        return {
          relPath,
          item: {
            extracted,
            contentHash: hashContent(buf),
            mtimeMs: Math.trunc(stat.mtimeMs),
            sizeBytes: stat.size,
          },
        };
      }),
    );

    for (let i = 0; i < batchResults.length; i++) {
      const res = batchResults[i]!;
      const completed = batchStart + i + 1;
      if (res.item !== undefined) {
        totalNodes += res.item.extracted.nodes.length;
        totalEdges += res.item.extracted.edges.length;
        extractedList.push(res.item);
      }
      emitProgress?.({
        phase: "extract",
        completed,
        total: totalFiles,
        currentPath: res.relPath,
        domainId: res.item?.extracted.domainId,
        indexedFiles: extractedList.length,
        nodesCount: totalNodes,
        edgesCount: totalEdges,
      });
    }
  }

  emitProgress?.({
    phase: "commit",
    completed: extractedList.length,
    total: extractedList.length,
    indexedFiles: extractedList.length,
    nodesCount: totalNodes,
    edgesCount: totalEdges,
  });

  const db = openWritableDb(options.baseDbPath, false);
  try {
    const nowMs = Date.now();
    let failedFiles = 0;
    let retriedRefs = 0;

    runImmediateTransaction(db, () => {
      const insertedAllNodes: Array<{ name: string; symbolUri: string; fileId: number }> = [];
      for (const entry of extractedList) {
        if (entry.extracted.parseStatus === "failed") failedFiles++;
        const fileId = upsertExtractedFile(db, entry.extracted, {
          contentHash: entry.contentHash,
          mtimeMs: entry.mtimeMs,
          sizeBytes: entry.sizeBytes,
          nowMs,
        });
        for (const n of entry.extracted.nodes) {
          insertedAllNodes.push({ name: n.name, symbolUri: n.symbolUri, fileId });
        }
      }
      if (insertedAllNodes.length > 0) {
        retriedRefs = retryUnresolvedRefsForNodes(
          db,
          insertedAllNodes,
          insertedAllNodes[0]!.fileId,
        );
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
}
