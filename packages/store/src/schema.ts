/**
 * Raise this when extraction changes what a graph contains. Stores written by another version
 * are reported as outdated, and their overlays are parsed again.
 */
export const GRAPH_VERSION = "3";

export const SHARED_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS files (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  relative_path  TEXT NOT NULL UNIQUE,
  domain_id      TEXT NOT NULL,
  blob_sha       TEXT,
  content_hash   TEXT NOT NULL,
  mtime_ms       INTEGER,
  size_bytes     INTEGER NOT NULL,
  parse_status   TEXT NOT NULL CHECK (parse_status IN ('ok', 'failed')),
  parse_error    TEXT,
  updated_at_ms  INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS nodes (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id        INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  symbol_uri     TEXT NOT NULL,
  name           TEXT NOT NULL,
  kind           TEXT NOT NULL,
  start_line     INTEGER NOT NULL,
  end_line       INTEGER NOT NULL,
  provenance     TEXT NOT NULL CHECK (
    provenance IN (
      'scip_exact',
      'ast_syntax',
      'cross_boundary_exact',
      'cross_boundary_inferred',
      'git_cochange'
    )
  ),
  confidence     REAL NOT NULL DEFAULT 1.0,
  metadata_json  TEXT
) STRICT;

CREATE INDEX IF NOT EXISTS idx_nodes_file ON nodes(file_id);
CREATE INDEX IF NOT EXISTS idx_nodes_uri  ON nodes(symbol_uri);
CREATE INDEX IF NOT EXISTS idx_nodes_name ON nodes(name);

CREATE TABLE IF NOT EXISTS edges (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  source_uri        TEXT NOT NULL,
  target_uri        TEXT NOT NULL,
  kind              TEXT NOT NULL,
  file_id           INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  source_file_path  TEXT,
  line              INTEGER,
  col               INTEGER,
  provenance        TEXT NOT NULL CHECK (
    provenance IN (
      'scip_exact',
      'ast_syntax',
      'cross_boundary_exact',
      'cross_boundary_inferred',
      'git_cochange'
    )
  ),
  confidence        REAL NOT NULL DEFAULT 1.0
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_edges_identity
  ON edges(source_uri, target_uri, kind, IFNULL(line, -1), IFNULL(col, -1));

CREATE INDEX IF NOT EXISTS idx_edges_source ON edges(source_uri, kind);
CREATE INDEX IF NOT EXISTS idx_edges_target ON edges(target_uri, kind);
CREATE INDEX IF NOT EXISTS idx_edges_file   ON edges(file_id);

CREATE TABLE IF NOT EXISTS unresolved_refs (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  source_uri     TEXT NOT NULL,
  file_id        INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  target_name    TEXT NOT NULL,
  name_tail      TEXT NOT NULL,
  line           INTEGER,
  col            INTEGER,
  status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'failed'))
) STRICT;

CREATE INDEX IF NOT EXISTS idx_unresolved_tail
  ON unresolved_refs(name_tail)
  WHERE status IN ('pending', 'failed');

CREATE TABLE IF NOT EXISTS object_members (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id        INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  key_path       TEXT NOT NULL,
  value_preview  TEXT
) STRICT;

CREATE INDEX IF NOT EXISTS idx_object_members_file ON object_members(file_id);

CREATE TABLE IF NOT EXISTS meta (
  key            TEXT PRIMARY KEY,
  value          TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS name_segment_vocab (
  segment        TEXT PRIMARY KEY,
  symbol_count   INTEGER NOT NULL DEFAULT 1
) WITHOUT ROWID;

CREATE VIRTUAL TABLE IF NOT EXISTS nodes_fts USING fts5(
  name,
  symbol_uri,
  content='nodes',
  content_rowid='id'
);

CREATE TRIGGER IF NOT EXISTS nodes_fts_ai AFTER INSERT ON nodes BEGIN
  INSERT INTO nodes_fts(rowid, name, symbol_uri) VALUES (new.id, new.name, new.symbol_uri);
END;

CREATE TRIGGER IF NOT EXISTS nodes_fts_ad AFTER DELETE ON nodes BEGIN
  INSERT INTO nodes_fts(nodes_fts, rowid, name, symbol_uri) VALUES ('delete', old.id, old.name, old.symbol_uri);
END;

CREATE VIRTUAL TABLE IF NOT EXISTS object_members_fts USING fts5(
  key_path,
  value_preview,
  content='object_members',
  content_rowid='id',
  detail=none,
  columnsize=0
);

CREATE TRIGGER IF NOT EXISTS object_members_fts_ai AFTER INSERT ON object_members BEGIN
  INSERT INTO object_members_fts(rowid, key_path, value_preview)
  VALUES (new.id, new.key_path, COALESCE(new.value_preview, ''));
END;

CREATE TRIGGER IF NOT EXISTS object_members_fts_ad AFTER DELETE ON object_members BEGIN
  INSERT INTO object_members_fts(object_members_fts, rowid, key_path, value_preview)
  VALUES ('delete', old.id, old.key_path, COALESCE(old.value_preview, ''));
END;
`;

export const DELTA_CONTROL_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS delta_files (
  relative_path  TEXT PRIMARY KEY,
  status         TEXT NOT NULL CHECK (status IN ('added', 'modified', 'deleted')),
  content_hash   TEXT,
  mtime_ms       INTEGER,
  size_bytes     INTEGER,
  updated_at_ms  INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS tombstones (
  relative_path  TEXT PRIMARY KEY,
  reason         TEXT NOT NULL CHECK (reason IN ('modified', 'deleted')),
  updated_at_ms  INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS graph_meta (
  key            TEXT PRIMARY KEY,
  value          TEXT NOT NULL
) WITHOUT ROWID;
`;
