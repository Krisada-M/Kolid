import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Provenance } from "@kolid/kernel/graph-types";
import { hashContent, isBinaryBuffer, toCanonicalPosixPath } from "./hash.js";
import { GRAPH_VERSION, PROVENANCES } from "./schema.js";
import { openReadOnlyDb, readStoreMeta, type SqliteDatabase } from "./sqlite-compat.js";

export interface StoredNodeRow {
  symbolUri: string;
  name: string;
  kind: string;
  filePath: string;
  startLine: number;
  endLine: number;
  provenance: Provenance;
  confidence: number;
  metadataJson: string | null;
}

export interface StoredEdgeRow {
  sourceUri: string;
  targetUri: string;
  kind: string;
  filePath: string;
  line: number | null;
  col: number | null;
  provenance: Provenance;
  confidence: number;
}

export interface DeltaChangeRow {
  filePath: string;
  status: "added" | "modified" | "deleted";
  contentHash: string | null;
}

export interface StoreCoverageSummary {
  totalIndexedFiles: number;
  byDomain: Record<string, number>;
  failedFileCount: number;
  totalNodes: number;
  totalEdges: number;
  totalObjectMembers: number;
  unresolvedRefCount: number;
  internalUnresolvedRefCount: number;
  /**
   * Share of in-repo references the graph resolved: edges / (edges + internal unresolved),
   * floored to 2 decimals so it never rounds up to 100 while gaps remain. `undefined` without refs.
   */
  internalRefResolvedPct: number | undefined;
  /** Unresolved references into code outside the repo (packages, runtimes); not a coverage gap. */
  externalRefCount: number;
  topUnresolvedRefs: Array<{ targetName: string; count: number }>;
  zeroArtifactFiles: string[];
  trackedFileCount?: number | undefined;
  supportedTrackedFileCount?: number | undefined;
  coveredSupportedFileCount?: number | undefined;
  supportedCoveragePct?: number | undefined;
  unsupportedSkippedCount?: number | undefined;
  unindexedByExtension?: Record<string, number> | undefined;
}

export interface WorktreeSyncDiagnostics {
  dirtyCount: number;
  state: "in-sync" | "drift-detected";
  driftFiles: string[];
}

/** Extension key used for coverage buckets: lowercased `.ext`, or `(none)`. */
function extensionKey(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "(none)";
}

function sortedCounts(counts: Map<string, number>): Record<string, number> {
  return Object.fromEntries([...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
}

const MAX_SYNC_FILE_BYTES = 2 * 1024 * 1024;

export interface StoreStatusSummary {
  baseFileCount: number;
  deltaFileCount: number;
  tombstoneCount: number;
  /** The base was indexed by another Kolid version, so its graph may lack or misplace symbols. */
  outdated: boolean;
  failedFiles: Array<{ filePath: string; error: string | null }>;
}

function toNodeRow(r: Record<string, unknown>): StoredNodeRow {
  return {
    symbolUri: String(r["symbol_uri"]),
    name: String(r["name"]),
    kind: String(r["kind"]),
    filePath: String(r["relative_path"]),
    startLine: Number(r["start_line"]),
    endLine: Number(r["end_line"]),
    provenance: r["provenance"] as Provenance,
    confidence: Number(r["confidence"]),
    metadataJson: (r["metadata_json"] as string | null) ?? null,
  };
}

const ALL_EDGES = `
  SELECT e.source_uri, e.target_uri, e.kind, COALESCE(e.source_file_path, f.relative_path) AS relative_path, e.line, e.col, e.provenance, e.confidence
  FROM edges e
  JOIN files f ON f.id = e.file_id
`;

const BY_KIND = `${ALL_EDGES} WHERE e.kind = ?`;

/**
 * UnifiedReadView merges a read-only Base Store with an optional Worktree Delta Overlay
 * using an in-memory tombstone Set<string> and per-DB prepared statements
 * (explicitly avoiding slow cross-DB recursive CTEs).
 */
export class UnifiedReadView {
  private readonly baseDb: SqliteDatabase;
  private readonly deltaDb: SqliteDatabase | undefined;
  private readonly tombstones: Set<string>;

  constructor(baseDbPath: string, deltaDbPath?: string | undefined) {
    this.baseDb = openReadOnlyDb(baseDbPath);
    this.deltaDb = deltaDbPath !== undefined ? openReadOnlyDb(deltaDbPath) : undefined;
    this.tombstones = new Set<string>();

    if (this.deltaDb !== undefined) {
      const rows = this.deltaDb
        .prepare("SELECT relative_path FROM tombstones")
        .all() as Array<{ relative_path: string }>;
      for (const r of rows) {
        this.tombstones.add(r.relative_path);
      }
    }
  }

  close(): void {
    this.baseDb.close();
    this.deltaDb?.close();
  }

  getTombstones(): ReadonlySet<string> {
    return this.tombstones;
  }

  /** Every path the Worktree Delta Overlay tracks against the Base Store, sorted by path. */
  getDeltaChanges(): DeltaChangeRow[] {
    if (this.deltaDb === undefined) return [];
    return this.deltaDb
      .prepare("SELECT relative_path, status, content_hash FROM delta_files ORDER BY relative_path")
      .all()
      .map((r) => ({
        filePath: String(r["relative_path"]),
        status: r["status"] as DeltaChangeRow["status"],
        contentHash: (r["content_hash"] as string | null) ?? null,
      }));
  }

  /** Nodes whose URI, name, or qualified name (`Class.method`) is exactly `query`. */
  findNodesByExactName(query: string): StoredNodeRow[] {
    const tail = query.slice(query.lastIndexOf(".") + 1);
    const out: StoredNodeRow[] = [];
    const collect = (db: SqliteDatabase, applyTombstone: boolean): void => {
      const rows = db
        .prepare(
          `SELECT n.symbol_uri, n.name, n.kind, f.relative_path, n.start_line, n.end_line,
                  n.provenance, n.confidence, n.metadata_json
             FROM nodes n JOIN files f ON f.id = n.file_id
            WHERE n.symbol_uri = ? OR n.name = ?
               OR (n.name = ? AND substr(n.symbol_uri, instr(n.symbol_uri, '#') + 1) = ?)
            ORDER BY n.symbol_uri`,
        )
        .all(query, query, tail, query) as Array<Record<string, unknown>>;
      for (const r of rows) {
        const row = toNodeRow(r);
        if (!(applyTombstone && this.tombstones.has(row.filePath))) out.push(row);
      }
    };
    if (this.deltaDb !== undefined) collect(this.deltaDb, false);
    collect(this.baseDb, true);
    return out;
  }

  findNodesByUriOrName(query: string, limit = 50): StoredNodeRow[] {
    const out: StoredNodeRow[] = [];
    const seen = new Set<string>();

    const likeQueryText = `
      SELECT n.symbol_uri, n.name, n.kind, f.relative_path, n.start_line, n.end_line,
             n.provenance, n.confidence, n.metadata_json
      FROM nodes n
      JOIN files f ON f.id = n.file_id
      WHERE n.symbol_uri = ? OR n.name = ? OR n.name LIKE ?
      LIMIT ?
    `;

    const ftsQueryText = `
      SELECT n.symbol_uri, n.name, n.kind, f.relative_path, n.start_line, n.end_line,
             n.provenance, n.confidence, n.metadata_json
      FROM nodes_fts fts
      JOIN nodes n ON n.id = fts.rowid
      JOIN files f ON f.id = n.file_id
      WHERE nodes_fts MATCH ?
      LIMIT ?
    `;

    const safeFtsToken = /^[A-Za-z0-9_]{2,}$/.test(query) ? `${query}*` : undefined;
    const likePattern = `%${query}%`;

    const collect = (db: SqliteDatabase, applyTombstone: boolean): void => {
      const combinedRows: Array<{
        symbol_uri: string;
        name: string;
        kind: string;
        relative_path: string;
        start_line: number;
        end_line: number;
        provenance: Provenance;
        confidence: number;
        metadata_json: string | null;
      }> = [];

      if (safeFtsToken !== undefined) {
        try {
          combinedRows.push(
            ...(db.prepare(ftsQueryText).all(safeFtsToken, limit) as typeof combinedRows),
          );
        } catch {
          // fallback to LIKE query below
        }
      }

      if (combinedRows.length < limit) {
        combinedRows.push(
          ...(db.prepare(likeQueryText).all(query, query, likePattern, limit) as typeof combinedRows),
        );
      }

      const rows = combinedRows;
      for (const r of rows) {
        if (applyTombstone && this.tombstones.has(r.relative_path)) continue;
        const key = `${r.relative_path}::${r.symbol_uri}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          symbolUri: r.symbol_uri,
          name: r.name,
          kind: r.kind,
          filePath: r.relative_path,
          startLine: r.start_line,
          endLine: r.end_line,
          provenance: r.provenance,
          confidence: r.confidence,
          metadataJson: r.metadata_json,
        });
      }
    };

    if (this.deltaDb !== undefined) collect(this.deltaDb, false);
    collect(this.baseDb, true);
    return out.slice(0, limit);
  }

  getIncomingEdges(targetUri: string): StoredEdgeRow[] {
    const queryText = `
      SELECT e.source_uri, e.target_uri, e.kind, COALESCE(e.source_file_path, f.relative_path) AS relative_path, e.line, e.col, e.provenance, e.confidence
      FROM edges e
      JOIN files f ON f.id = e.file_id
      WHERE e.target_uri = ?
    `;
    return this.queryEdges(queryText, [targetUri]);
  }

  getOutgoingEdges(sourceUri: string): StoredEdgeRow[] {
    const queryText = `
      SELECT e.source_uri, e.target_uri, e.kind, COALESCE(e.source_file_path, f.relative_path) AS relative_path, e.line, e.col, e.provenance, e.confidence
      FROM edges e
      JOIN files f ON f.id = e.file_id
      WHERE e.source_uri = ?
    `;
    return this.queryEdges(queryText, [sourceUri]);
  }

  getAllEdgesByKind(kind: string): StoredEdgeRow[] {
    return this.queryEdges(BY_KIND, [kind]);
  }

  /** Edges the base has in files this work changed or deleted, as they were. */
  getReplacedEdgesByKind(kind: string): StoredEdgeRow[] {
    return this.tombstones.size === 0 ? [] : this.queryEdges(BY_KIND, [kind], "replaced");
  }

  /** Symbols the base has in files this work changed or deleted. */
  getReplacedSymbols(): string[] {
    const query = this.baseDb.prepare("SELECT n.symbol_uri AS uri FROM nodes n JOIN files f ON f.id = n.file_id WHERE f.relative_path = ?");
    return [...this.tombstones].flatMap((path) => query.all(path).map((r) => String(r["uri"])));
  }

  /** The whole graph in memory, for walks that would otherwise run a query per step. */
  loadGraph(): { nodes: StoredNodeRow[]; edges: StoredEdgeRow[] } {
    const edges: StoredEdgeRow[] = [];
    const inDelta = new Set<string>();
    // Names are looked up here once each, instead of joined to every row.
    const collectEdges = (db: SqliteDatabase, isBase: boolean): void => {
      const names = (table: string, column: string): Map<number, string> =>
        new Map(db.prepare(`SELECT id, ${column} AS name FROM ${table}`).all().map((r) => [Number(r["id"]), String(r["name"])]));
      const uris = names("uris", "uri");
      const paths = names("files", "relative_path");
      for (const r of db.prepare("SELECT source_id, target_id, kind_id, line, col, file_id, source_file_path, provenance, confidence FROM edge_rows").all()) {
        const filePath = (r["source_file_path"] as string | null) ?? paths.get(r["file_id"] as number) ?? "";
        if (isBase && this.tombstones.has(filePath)) continue;
        const line = r["line"] as number;
        const col = r["col"] as number;
        const edge: StoredEdgeRow = {
          sourceUri: uris.get(r["source_id"] as number) ?? "",
          targetUri: uris.get(r["target_id"] as number) ?? "",
          kind: uris.get(r["kind_id"] as number) ?? "",
          filePath,
          line: line < 0 ? null : line,
          col: col < 0 ? null : col,
          provenance: PROVENANCES[r["provenance"] as number] as Provenance,
          confidence: r["confidence"] as number,
        };
        if (this.deltaDb !== undefined && (!isBase || inDelta.size > 0)) {
          const key = `${edge.sourceUri}|${edge.targetUri}|${edge.kind}|${line}|${col}`;
          if (!isBase) inDelta.add(key);
          else if (inDelta.has(key)) continue;
        }
        edges.push(edge);
      }
    };
    if (this.isOutdated()) edges.push(...this.queryEdges(ALL_EDGES, []));
    else {
      if (this.deltaDb !== undefined) collectEdges(this.deltaDb, false);
      collectEdges(this.baseDb, true);
    }
    const nodes: StoredNodeRow[] = [];
    const collect = (db: SqliteDatabase, applyTombstone: boolean): void => {
      const rows = db
        .prepare(
          `SELECT n.symbol_uri, n.name, n.kind, f.relative_path, n.start_line, n.end_line, n.provenance, n.confidence, n.metadata_json
             FROM nodes n JOIN files f ON f.id = n.file_id`,
        )
        .all();
      for (const r of rows) {
        const row = toNodeRow(r);
        if (!(applyTombstone && this.tombstones.has(row.filePath))) nodes.push(row);
      }
    };
    if (this.deltaDb !== undefined) collect(this.deltaDb, false);
    collect(this.baseDb, true);
    return { nodes, edges };
  }

  getNodesInFile(relativePath: string): StoredNodeRow[] {
    const queryText = `
      SELECT n.symbol_uri, n.name, n.kind, f.relative_path, n.start_line, n.end_line,
             n.provenance, n.confidence, n.metadata_json
      FROM nodes n
      JOIN files f ON f.id = n.file_id
      WHERE f.relative_path = ?
      ORDER BY n.start_line ASC
    `;
    const deltaRows =
      this.deltaDb !== undefined
        ? this.deltaDb.prepare(queryText).all(relativePath).map(toNodeRow)
        : [];
    if (deltaRows.length > 0 || this.tombstones.has(relativePath)) {
      return deltaRows;
    }
    return this.baseDb.prepare(queryText).all(relativePath).map(toNodeRow);
  }

  isOutdated(): boolean {
    return readStoreMeta(this.baseDb)["graph_version"] !== GRAPH_VERSION;
  }

  getStatus(): StoreStatusSummary {
    const baseCountRow = this.baseDb
      .prepare("SELECT COUNT(*) AS cnt FROM files")
      .get() as { cnt?: number } | undefined;

    const deltaCountRow =
      this.deltaDb !== undefined
        ? (this.deltaDb.prepare("SELECT COUNT(*) AS cnt FROM delta_files WHERE status <> 'deleted'").get() as
            | { cnt?: number }
            | undefined)
        : undefined;

    const failedFiles: Array<{ filePath: string; error: string | null }> = [];
    const seen = new Set<string>();

    const collectFailed = (db: SqliteDatabase, applyTombstone: boolean): void => {
      const rows = db
        .prepare("SELECT relative_path, parse_error FROM files WHERE parse_status = 'failed'")
        .all() as Array<{ relative_path: string; parse_error: string | null }>;
      for (const r of rows) {
        if (applyTombstone && this.tombstones.has(r.relative_path)) continue;
        if (seen.has(r.relative_path)) continue;
        seen.add(r.relative_path);
        failedFiles.push({ filePath: r.relative_path, error: r.parse_error });
      }
    };

    if (this.deltaDb !== undefined) collectFailed(this.deltaDb, false);
    collectFailed(this.baseDb, true);

    return {
      baseFileCount: Number(baseCountRow?.cnt ?? 0),
      deltaFileCount: Number(deltaCountRow?.cnt ?? 0),
      tombstoneCount: this.tombstones.size,
      outdated: this.isOutdated(),
      failedFiles,
    };
  }

  /**
   * Honest coverage over Delta + non-tombstoned Base files. With `trackedFiles`, the
   * provider matcher metadata recorded at index time splits them into supported code
   * vs unsupported (non-code) files, so non-code never dilutes the coverage percentage.
   */
  getCoverageSummary(trackedFiles?: readonly string[]): StoreCoverageSummary {
    const fileQuery = `
      SELECT f.relative_path, f.domain_id, f.parse_status,
             (SELECT COUNT(*) FROM nodes WHERE file_id = f.id) AS n,
             (SELECT COUNT(*) FROM edges WHERE file_id = f.id AND kind <> 'member_of') AS e,
             (SELECT COUNT(*) FROM object_members WHERE file_id = f.id) AS m
      FROM files f
    `;
    const refQuery = `
      SELECT f.relative_path, u.target_name, COUNT(*) AS c
      FROM unresolved_refs u
      JOIN files f ON f.id = u.file_id
      GROUP BY f.relative_path, u.target_name
    `;
    const files = new Map<string, { domain: string; ok: boolean; n: number; e: number; m: number }>();
    const refCounts = new Map<string, number>();
    const collect = (db: SqliteDatabase, isBase: boolean): void => {
      const fromDelta = new Set(files.keys());
      const hidden = (p: string): boolean => isBase && (this.tombstones.has(p) || fromDelta.has(p));
      for (const r of db.prepare(fileQuery).all()) {
        const path = String(r["relative_path"]);
        if (hidden(path)) continue;
        files.set(path, {
          domain: String(r["domain_id"]),
          ok: r["parse_status"] === "ok",
          n: Number(r["n"]),
          e: Number(r["e"]),
          m: Number(r["m"]),
        });
      }
      for (const r of db.prepare(refQuery).all()) {
        if (hidden(String(r["relative_path"]))) continue;
        const target = String(r["target_name"]);
        refCounts.set(target, (refCounts.get(target) ?? 0) + Number(r["c"]));
      }
    };
    if (this.deltaDb !== undefined) collect(this.deltaDb, false);
    collect(this.baseDb, true);

    const byDomain = new Map<string, number>();
    const zeroArtifactFiles: string[] = [];
    let failedFileCount = 0;
    let totalNodes = 0;
    let totalEdges = 0;
    let totalObjectMembers = 0;
    for (const [path, f] of files) {
      byDomain.set(f.domain, (byDomain.get(f.domain) ?? 0) + 1);
      if (!f.ok) failedFileCount++;
      else if (f.n + f.e + f.m === 0) zeroArtifactFiles.push(path);
      totalNodes += f.n;
      totalEdges += f.e;
      totalObjectMembers += f.m;
    }

    // Paths inside the repo (files, extension-less stems, directories) for internal-ref detection.
    const repoPaths = new Set<string>();
    for (const path of trackedFiles ?? files.keys()) {
      repoPaths.add(path);
      const dot = path.lastIndexOf(".");
      if (dot > path.lastIndexOf("/") + 1) repoPaths.add(path.slice(0, dot));
      for (let slash = path.indexOf("/"); slash > 0; slash = path.indexOf("/", slash + 1)) {
        repoPaths.add(path.slice(0, slash));
      }
    }
    // Ref targets may carry a `#member` fragment; only the module/path part decides locality.
    const isInternalRef = (target: string): boolean => {
      const spec = target.split("#", 1)[0] ?? target;
      return (
        spec.startsWith("./") ||
        spec.startsWith("../") ||
        spec.startsWith("@/") ||
        (spec.includes("/") && repoPaths.has(toCanonicalPosixPath(spec).replace(/^\/+/, "")))
      );
    };

    let unresolvedRefCount = 0;
    let internalUnresolvedRefCount = 0;
    for (const [target, count] of refCounts) {
      unresolvedRefCount += count;
      if (isInternalRef(target)) internalUnresolvedRefCount += count;
    }

    const summary: StoreCoverageSummary = {
      totalIndexedFiles: files.size,
      byDomain: sortedCounts(byDomain),
      failedFileCount,
      totalNodes,
      totalEdges,
      totalObjectMembers,
      unresolvedRefCount,
      internalUnresolvedRefCount,
      internalRefResolvedPct:
        totalEdges + internalUnresolvedRefCount > 0
          ? Math.floor((totalEdges * 10000) / (totalEdges + internalUnresolvedRefCount)) / 100
          : undefined,
      externalRefCount: unresolvedRefCount - internalUnresolvedRefCount,
      topUnresolvedRefs: [...refCounts]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 10)
        .map(([targetName, count]) => ({ targetName, count })),
      zeroArtifactFiles: zeroArtifactFiles.sort().slice(0, 20),
    };
    if (trackedFiles === undefined) return summary;

    summary.trackedFileCount = trackedFiles.length;
    const isSupported = this.supportedMatcher();
    if (isSupported === undefined) return summary;

    let supported = 0;
    let covered = 0;
    const unsupportedByExt = new Map<string, number>();
    for (const path of trackedFiles) {
      if (isSupported(path)) {
        supported++;
        if (files.has(path)) covered++;
      } else {
        const ext = extensionKey(path);
        unsupportedByExt.set(ext, (unsupportedByExt.get(ext) ?? 0) + 1);
      }
    }
    summary.supportedTrackedFileCount = supported;
    summary.coveredSupportedFileCount = covered;
    summary.supportedCoveragePct = supported > 0 ? Math.round((covered * 1000) / supported) / 10 : undefined;
    summary.unsupportedSkippedCount = trackedFiles.length - supported;
    summary.unindexedByExtension = sortedCounts(unsupportedByExt);
    return summary;
  }

  /**
   * Compare dirty worktree paths (e.g. from `git status --porcelain`) against the delta
   * overlay: each indexable dirty file must be reflected with its current content.
   */
  diagnoseWorktreeSync(worktreeRoot: string, dirtyPaths: readonly string[]): WorktreeSyncDiagnostics {
    const deltaByPath = new Map(this.getDeltaChanges().map((c) => [c.filePath, c]));
    const baseHashStmt = this.baseDb.prepare("SELECT content_hash FROM files WHERE relative_path = ?");
    const isSupported = this.supportedMatcher();
    const maxBytes = Number(readStoreMeta(this.baseDb)["max_file_bytes"] ?? MAX_SYNC_FILE_BYTES);
    const driftFiles: string[] = [];
    for (const raw of dirtyPaths) {
      const path = toCanonicalPosixPath(raw);
      const delta = deltaByPath.get(path);
      const baseHash = baseHashStmt.get(path)?.["content_hash"] as string | undefined;
      let buf: Buffer | undefined;
      try {
        const st = statSync(join(worktreeRoot, path));
        if (st.isFile() && st.size <= maxBytes) buf = readFileSync(join(worktreeRoot, path));
        else if (st.isFile()) continue;
      } catch {
        buf = undefined;
      }
      if (buf === undefined) {
        const reflected = baseHash === undefined ? delta === undefined || delta.status === "deleted" : delta?.status === "deleted";
        if (!reflected) driftFiles.push(path);
        continue;
      }
      if (isBinaryBuffer(buf)) continue;
      if (delta === undefined && baseHash === undefined && !(isSupported?.(path) ?? false)) continue;
      const expected = delta !== undefined ? delta.contentHash : baseHash;
      if (hashContent(buf) !== expected) driftFiles.push(path);
    }
    return {
      dirtyCount: dirtyPaths.length,
      state: driftFiles.length > 0 ? "drift-detected" : "in-sync",
      driftFiles: driftFiles.slice(0, 20),
    };
  }

  /**
   * Matcher built from `supported_extensions` / `supported_filenames` recorded at index time;
   * `excluded_filenames` (e.g. generated lockfiles) never count as supported.
   */
  private supportedMatcher(): ((path: string) => boolean) | undefined {
    const meta = readStoreMeta(this.baseDb);
    const extRaw = meta["supported_extensions"];
    const namesRaw = meta["supported_filenames"];
    if (extRaw === undefined && namesRaw === undefined) return undefined;
    const strings = (raw: string | undefined): string[] => {
      const parsed: unknown = raw === undefined ? [] : JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
    };
    const exts = new Set(strings(extRaw).map((e) => e.toLowerCase()));
    const names = new Set(strings(namesRaw));
    const excluded = new Set(strings(meta["excluded_filenames"]));
    return (path) => {
      const base = path.slice(path.lastIndexOf("/") + 1);
      return !excluded.has(base) && (names.has(base) || exts.has(extensionKey(path)));
    };
  }

  private queryEdges(queryText: string, params: unknown[], from: "current" | "replaced" = "current"): StoredEdgeRow[] {
    const out: StoredEdgeRow[] = [];
    const seen = new Set<string>();

    const collect = (db: SqliteDatabase, isBase: boolean): void => {
      const rows = db.prepare(queryText).all(...params) as Array<{
        source_uri: string;
        target_uri: string;
        kind: string;
        relative_path: string;
        line: number | null;
        col: number | null;
        provenance: Provenance;
        confidence: number;
      }>;
      for (const r of rows) {
        if (isBase && this.tombstones.has(r.relative_path) !== (from === "replaced")) continue;
        const dedupKey = `${r.source_uri}|${r.target_uri}|${r.kind}|${r.line ?? -1}|${r.col ?? -1}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        out.push({
          sourceUri: r.source_uri,
          targetUri: r.target_uri,
          kind: r.kind,
          filePath: r.relative_path,
          line: r.line,
          col: r.col,
          provenance: r.provenance,
          confidence: r.confidence,
        });
      }
    };

    if (this.deltaDb !== undefined && from === "current") collect(this.deltaDb, false);
    collect(this.baseDb, true);
    return out;
  }
}
