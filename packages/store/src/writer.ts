import type { CanonicalEdge, ExtractedFileResult, ModuleRefContext } from "@kolid/kernel/graph-types";
import { PROVENANCES } from "./schema.js";
import type { SqliteDatabase, SqliteStatement } from "./sqlite-compat.js";

interface Statements {
  fileId: SqliteStatement;
  deleteFile: SqliteStatement;
  insertFile: SqliteStatement;
  insertNode: SqliteStatement;
  insertEdge: SqliteStatement;
  insertUnresolved: SqliteStatement;
  insertMember: SqliteStatement;
  findUri: SqliteStatement;
  insertUri: SqliteStatement;
}

const prepared = new WeakMap<SqliteDatabase, Statements>();

/** Compiling these for each file would cost more than running them. */
function statements(db: SqliteDatabase): Statements {
  let found = prepared.get(db);
  if (found === undefined) {
    found = {
      fileId: db.prepare("SELECT id FROM files WHERE relative_path = ?"),
      deleteFile: db.prepare("DELETE FROM files WHERE id = ?"),
      insertFile: db.prepare(
        `INSERT INTO files(
          relative_path, domain_id, blob_sha, content_hash, mtime_ms, size_bytes, parse_status, parse_error, updated_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      insertNode: db.prepare(
        `INSERT INTO nodes(file_id, symbol_uri, name, kind, start_line, end_line, provenance, confidence, metadata_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      insertEdge: db.prepare(
        `INSERT OR IGNORE INTO edge_rows(source_id, target_id, kind_id, line, col, file_id, source_file_path, provenance, confidence)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      insertUnresolved: db.prepare(
        `INSERT INTO unresolved_refs(source_uri, file_id, target_name, name_tail, line, col, status)
         VALUES (?, ?, ?, ?, ?, ?, 'failed')`,
      ),
      insertMember: db.prepare("INSERT INTO object_members(file_id, key_path, value_preview) VALUES (?, ?, ?)"),
      findUri: db.prepare("SELECT id FROM uris WHERE uri = ?"),
      insertUri: db.prepare("INSERT INTO uris(uri) VALUES (?)"),
    };
    prepared.set(db, found);
  }
  return found;
}

/** Numbers given so far. Only a bulk load may share one between files: it alone writes the store. */
export type UriIds = Map<string, number>;

function uriId(db: SqliteDatabase, uri: string, ids: UriIds): number {
  let id = ids.get(uri);
  if (id === undefined) {
    const { findUri, insertUri } = statements(db);
    const row = findUri.get(uri);
    id = Number(row === undefined ? insertUri.run(uri).lastInsertRowid : row["id"]);
    ids.set(uri, id);
  }
  return id;
}

function writeEdge(
  db: SqliteDatabase,
  edge: Pick<CanonicalEdge, "sourceUri" | "targetUri" | "kind" | "provenance" | "confidence"> & { line?: number | null | undefined; col?: number | null | undefined },
  fileId: number,
  sourceFile: string | null,
  ids: UriIds,
): void {
  statements(db).insertEdge.run(
    uriId(db, edge.sourceUri, ids),
    uriId(db, edge.targetUri, ids),
    uriId(db, edge.kind, ids),
    edge.line ?? -1,
    edge.col ?? -1,
    fileId,
    sourceFile,
    PROVENANCES.indexOf(edge.provenance),
    edge.confidence,
  );
}

/** Edges kept with the file they lead to, because the file they start in is only in the base. */
export function deleteBorrowedEdges(db: SqliteDatabase): void {
  db.exec("DELETE FROM edge_rows WHERE source_file_path IS NOT NULL;");
  // Names outlive their edges; an overlay that has emptied starts over.
  db.exec("DELETE FROM uris WHERE NOT EXISTS (SELECT 1 FROM edge_rows);");
}

export function deleteFileArtifacts(db: SqliteDatabase, relativePath: string): void {
  const id = statements(db).fileId.get(relativePath)?.["id"];
  // External-content FTS5 triggers handle nodes_fts & object_members_fts on CASCADE delete
  if (id !== undefined) statements(db).deleteFile.run(id);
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
  ids: UriIds = new Map(),
): number {
  deleteFileArtifacts(db, extracted.relativePath);
  const { insertFile, insertNode, insertUnresolved, insertMember } = statements(db);
  const fileId = Number(
    insertFile.run(
      extracted.relativePath,
      extracted.domainId,
      meta.blobSha ?? null,
      meta.contentHash,
      meta.mtimeMs,
      meta.sizeBytes,
      extracted.parseStatus,
      extracted.parseError ?? null,
      meta.nowMs,
    ).lastInsertRowid,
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
  }
  for (const edge of extracted.edges) writeEdge(db, edge, fileId, null, ids);
  for (const ref of extracted.unresolvedRefs) {
    insertUnresolved.run(ref.sourceUri, fileId, ref.targetName, ref.nameTail, ref.line ?? null, ref.col ?? null);
  }
  for (const member of extracted.objectMembers) insertMember.run(fileId, member.keyPath, member.valuePreview ?? null);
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

  const ids: UriIds = new Map();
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
        const own = srcDb === targetDb;
        writeEdge(
          targetDb,
          { sourceUri: row.source_uri, targetUri: target.symbolUri, kind: "calls", line: row.line, col: row.col, provenance: "ast_syntax", confidence: 0.7 },
          // A base caller has no file row here, so its edge lives and dies with the target file.
          own ? row.file_id : target.fileId,
          own ? null : row.source_file_path,
          ids,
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
