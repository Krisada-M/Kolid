import type { Provenance } from "@kolid/kernel/graph-types";
import { openReadOnlyDb, type SqliteDatabase } from "./sqlite-compat.js";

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

export interface StoreStatusSummary {
  baseFileCount: number;
  deltaFileCount: number;
  tombstoneCount: number;
  failedFiles: Array<{ filePath: string; error: string | null }>;
}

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
    const queryText = `
      SELECT e.source_uri, e.target_uri, e.kind, COALESCE(e.source_file_path, f.relative_path) AS relative_path, e.line, e.col, e.provenance, e.confidence
      FROM edges e
      JOIN files f ON f.id = e.file_id
      WHERE e.kind = ?
    `;
    return this.queryEdges(queryText, [kind]);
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
    const mapRow = (r: Record<string, unknown>): StoredNodeRow => ({
      symbolUri: String(r["symbol_uri"]),
      name: String(r["name"]),
      kind: String(r["kind"]),
      filePath: String(r["relative_path"]),
      startLine: Number(r["start_line"]),
      endLine: Number(r["end_line"]),
      provenance: r["provenance"] as Provenance,
      confidence: Number(r["confidence"]),
      metadataJson: (r["metadata_json"] as string | null) ?? null,
    });

    const deltaRows =
      this.deltaDb !== undefined
        ? this.deltaDb.prepare(queryText).all(relativePath).map(mapRow)
        : [];
    if (deltaRows.length > 0 || this.tombstones.has(relativePath)) {
      return deltaRows;
    }
    return this.baseDb.prepare(queryText).all(relativePath).map(mapRow);
  }

  getStatus(): StoreStatusSummary {
    const baseCountRow = this.baseDb
      .prepare("SELECT COUNT(*) AS cnt FROM files")
      .get() as { cnt?: number } | undefined;

    const deltaCountRow =
      this.deltaDb !== undefined
        ? (this.deltaDb.prepare("SELECT COUNT(*) AS cnt FROM files").get() as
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
      failedFiles,
    };
  }

  private queryEdges(queryText: string, params: unknown[]): StoredEdgeRow[] {
    const out: StoredEdgeRow[] = [];
    const seen = new Set<string>();

    const collect = (db: SqliteDatabase, applyTombstone: boolean): void => {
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
        if (applyTombstone && this.tombstones.has(r.relative_path)) continue;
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

    if (this.deltaDb !== undefined) collect(this.deltaDb, false);
    collect(this.baseDb, true);
    return out;
  }
}
