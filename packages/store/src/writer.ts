import type { ExtractedFileResult, ModuleRefContext } from "@kolid/kernel/graph-types";
import { splitIdentifierSegments } from "./hash.js";
import type { SqliteDatabase } from "./sqlite-compat.js";

export function deleteFileArtifacts(db: SqliteDatabase, relativePath: string): void {
  const existing = db
    .prepare("SELECT id FROM files WHERE relative_path = ?")
    .get(relativePath) as { id?: number } | undefined;

  if (existing?.id === undefined) {
    return;
  }

  // Decrement name_segment_vocab for nodes being removed
  const oldNodes = db
    .prepare("SELECT name FROM nodes WHERE file_id = ?")
    .all(existing.id) as Array<{ name: string }>;

  const decVocab = db.prepare(
    "UPDATE name_segment_vocab SET symbol_count = symbol_count - 1 WHERE segment = ?",
  );
  for (const n of oldNodes) {
    for (const seg of splitIdentifierSegments(n.name)) {
      decVocab.run(seg);
    }
  }
  db.exec("DELETE FROM name_segment_vocab WHERE symbol_count <= 0;");

  // External-content FTS5 triggers handle nodes_fts & object_members_fts on CASCADE delete
  db.prepare("DELETE FROM files WHERE id = ?").run(existing.id);
}

export interface WriteFileRecordMeta {
  contentHash: string;
  blobSha?: string | undefined;
  mtimeMs: number;
  sizeBytes: number;
  nowMs: number;
}

export function upsertExtractedFile(
  db: SqliteDatabase,
  extracted: ExtractedFileResult,
  meta: WriteFileRecordMeta,
): number {
  deleteFileArtifacts(db, extracted.relativePath);

  const fileInsert = db
    .prepare(
      `INSERT INTO files(
        relative_path, domain_id, blob_sha, content_hash, mtime_ms, size_bytes, parse_status, parse_error, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      extracted.relativePath,
      extracted.domainId,
      meta.blobSha ?? null,
      meta.contentHash,
      meta.mtimeMs,
      meta.sizeBytes,
      extracted.parseStatus,
      extracted.parseError ?? null,
      meta.nowMs,
    );

  const fileId = Number(fileInsert.lastInsertRowid);

  const insertNode = db.prepare(
    `INSERT INTO nodes(file_id, symbol_uri, name, kind, start_line, end_line, provenance, confidence, metadata_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const upsertVocab = db.prepare(
    `INSERT INTO name_segment_vocab(segment, symbol_count) VALUES (?, 1)
     ON CONFLICT(segment) DO UPDATE SET symbol_count = symbol_count + 1`,
  );

  for (const node of extracted.nodes) {
    insertNode.run(
      fileId,
      node.symbolUri,
      node.name,
      node.kind,
      node.startLine,
      node.endLine,
      node.provenance,
      node.confidence,
      node.metadata !== undefined ? JSON.stringify(node.metadata) : null,
    );

    for (const seg of splitIdentifierSegments(node.name)) {
      upsertVocab.run(seg);
    }
  }

  const insertEdge = db.prepare(
    `INSERT OR IGNORE INTO edges(source_uri, target_uri, kind, file_id, source_file_path, line, col, provenance, confidence)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const edge of extracted.edges) {
    insertEdge.run(
      edge.sourceUri,
      edge.targetUri,
      edge.kind,
      fileId,
      extracted.relativePath,
      edge.line ?? null,
      edge.col ?? null,
      edge.provenance,
      edge.confidence,
    );
  }

  const insertUnresolved = db.prepare(
    `INSERT INTO unresolved_refs(source_uri, file_id, target_name, name_tail, line, col, status)
     VALUES (?, ?, ?, ?, ?, ?, 'failed')`,
  );
  for (const ref of extracted.unresolvedRefs) {
    insertUnresolved.run(
      ref.sourceUri,
      fileId,
      ref.targetName,
      ref.nameTail,
      ref.line ?? null,
      ref.col ?? null,
    );
  }

  const insertMember = db.prepare(
    `INSERT INTO object_members(file_id, key_path, value_preview) VALUES (?, ?, ?)`,
  );
  for (const member of extracted.objectMembers) {
    insertMember.run(fileId, member.keyPath, member.valuePreview ?? null);
  }

  return fileId;
}

export type ResolveModuleFn = (ctx: ModuleRefContext) => string | undefined;

/** A name a file makes importable, and the symbol a ref to it should point at. */
export interface ExportedSymbol {
  name: string;
  symbolUri: string;
  filePath: string;
  fileId: number;
}

/**
 * Exports per file: its declarations, plus the aliases its `reexports` edges create
 * (`<barrel>#name` -> `<target>#name`), so a barrel added later answers refs like any module.
 * Members and nested functions are not importable, and may share a name with an export.
 */
const EXPORTS_SQL = `
  SELECT n.name AS name, n.symbol_uri AS symbolUri, f.relative_path AS filePath, n.file_id AS fileId
    FROM nodes n JOIN files f ON f.id = n.file_id
   WHERE n.kind NOT IN ('method', 'nested_function')
  UNION ALL
  SELECT substr(e.source_uri, instr(e.source_uri, '#') + 1), e.source_uri, f.relative_path, e.file_id
    FROM edges e JOIN files f ON f.id = e.file_id
   WHERE e.kind = 'reexports' AND instr(e.source_uri, '#') > 0`;

export function queryExports(db: SqliteDatabase, where = "", ...params: unknown[]): ExportedSymbol[] {
  return db.prepare(`SELECT * FROM (${EXPORTS_SQL}) ${where}`).all(...params) as unknown as ExportedSymbol[];
}

/**
 * Retry previously failed `unresolved_refs` of the form `<module>#<name>`: a ref links to an
 * export only when its module resolves to the exporting file. External modules, and refs
 * without a resolver, are never linked by name alone.
 */
export function retryUnresolvedRefs(
  targetDb: SqliteDatabase,
  exported: readonly ExportedSymbol[],
  repoRoot: string,
  resolveModule: ResolveModuleFn | undefined,
  /** Refs held by the Base Store; callers in `hidden` are superseded by the delta. */
  base?: { db: SqliteDatabase; hidden: ReadonlySet<string> },
): number {
  if (exported.length === 0 || resolveModule === undefined) return 0;

  const byTail = new Map<string, ExportedSymbol[]>();
  for (const n of exported) {
    const list = byTail.get(n.name);
    if (list !== undefined) {
      list.push(n);
    } else {
      byTail.set(n.name, [n]);
    }
  }

  const insertEdge = targetDb.prepare(
    `INSERT OR IGNORE INTO edges(source_uri, target_uri, kind, file_id, source_file_path, line, col, provenance, confidence)
     VALUES (?, ?, 'calls', ?, ?, ?, ?, 'ast_syntax', 0.7)`,
  );

  let resolvedCount = 0;
  const refsByTail = (db: SqliteDatabase) =>
    db.prepare(
      `SELECT u.id, u.source_uri, u.file_id, f.relative_path AS source_file_path, u.target_name, u.line, u.col
       FROM unresolved_refs u
       JOIN files f ON f.id = u.file_id
       WHERE u.name_tail = ? AND u.status IN ('pending', 'failed')`,
    );
  const sources = [{ db: targetDb, query: refsByTail(targetDb) }];
  if (base !== undefined) sources.push({ db: base.db, query: refsByTail(base.db) });

  for (const [tail, candidates] of byTail) {
    for (const { db: srcDb, query } of sources) {
      const rows = query.all(tail) as Array<{
        id: number;
        source_uri: string;
        file_id: number;
        source_file_path: string;
        target_name: string;
        line: number | null;
        col: number | null;
      }>;

      for (const row of rows) {
        if (srcDb !== targetDb && base?.hidden.has(row.source_file_path)) continue;
        const hash = row.target_name.lastIndexOf("#");
        if (hash < 0) continue;
        const moduleFile = resolveModule({
          repoRoot,
          relativePath: row.source_file_path,
          specifier: row.target_name.slice(0, hash),
        });
        // Overloads are several nodes with one symbol; only distinct symbols are ambiguous.
        const matches = candidates.filter((c) => c.filePath === moduleFile);
        const target = matches[0];
        if (target === undefined || matches.some((c) => c.symbolUri !== target.symbolUri)) continue;
        insertEdge.run(
          row.source_uri,
          target.symbolUri,
          // A base caller has no file row here, so its edge lives and dies with the target file.
          srcDb === targetDb ? row.file_id : target.fileId,
          row.source_file_path,
          row.line,
          row.col,
        );
        if (srcDb === targetDb) {
          targetDb.prepare("DELETE FROM unresolved_refs WHERE id = ?").run(row.id);
        }
        resolvedCount++;
      }
    }
  }

  return resolvedCount;
}
