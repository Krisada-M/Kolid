/**
 * Raise this when extraction changes what a graph contains. Stores written by another version
 * are reported as outdated, and their overlays are parsed again.
 */
export const GRAPH_VERSION = "5";

/** Order matters: `edge_rows.provenance` holds the position. */
export const PROVENANCES = ["scip_exact", "ast_syntax", "cross_boundary_exact", "cross_boundary_inferred", "git_cochange"] as const;

const TABLES_SQL = `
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

-- Every name an edge mentions, once. An edge refers to it by number.
CREATE TABLE IF NOT EXISTS uris (
  id             INTEGER PRIMARY KEY,
  uri            TEXT NOT NULL UNIQUE
) STRICT;

-- A missing line or column is -1, so that it can be part of the key.
CREATE TABLE IF NOT EXISTS edge_rows (
  source_id         INTEGER NOT NULL,
  target_id         INTEGER NOT NULL,
  kind_id           INTEGER NOT NULL,
  line              INTEGER NOT NULL,
  col               INTEGER NOT NULL,
  file_id           INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  -- Set only for an edge of another file than file_id.
  source_file_path  TEXT,
  provenance        INTEGER NOT NULL,
  confidence        REAL NOT NULL,
  PRIMARY KEY (source_id, target_id, kind_id, line, col)
) STRICT, WITHOUT ROWID;

CREATE VIEW IF NOT EXISTS edges AS
  SELECT s.uri AS source_uri, t.uri AS target_uri, k.uri AS kind, r.file_id AS file_id,
         r.source_file_path AS source_file_path, NULLIF(r.line, -1) AS line, NULLIF(r.col, -1) AS col,
         CASE r.provenance ${PROVENANCES.map((p, i) => `WHEN ${i} THEN '${p}'`).join(" ")} END AS provenance,
         r.confidence AS confidence
    FROM edge_rows r
    JOIN uris s ON s.id = r.source_id
    JOIN uris t ON t.id = r.target_id
    JOIN uris k ON k.id = r.kind_id;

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

CREATE TABLE IF NOT EXISTS object_members (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id        INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  key_path       TEXT NOT NULL,
  value_preview  TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS meta (
  key            TEXT PRIMARY KEY,
  value          TEXT NOT NULL
) WITHOUT ROWID;

CREATE VIRTUAL TABLE IF NOT EXISTS nodes_fts USING fts5(
  name,
  symbol_uri,
  content='nodes',
  content_rowid='id'
);

CREATE VIRTUAL TABLE IF NOT EXISTS object_members_fts USING fts5(
  key_path,
  value_preview,
  content='object_members',
  content_rowid='id',
  detail=none,
  columnsize=0
);

`;

/** Left out while a base is filled, because building them at the end is much cheaper. */
const INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS idx_nodes_file ON nodes(file_id);
CREATE INDEX IF NOT EXISTS idx_nodes_uri  ON nodes(symbol_uri);
CREATE INDEX IF NOT EXISTS idx_nodes_name ON nodes(name);
CREATE INDEX IF NOT EXISTS idx_unresolved_tail
  ON unresolved_refs(name_tail)
  WHERE status IN ('pending', 'failed');
CREATE INDEX IF NOT EXISTS idx_object_members_file ON object_members(file_id);
CREATE INDEX IF NOT EXISTS idx_edge_rows_target ON edge_rows(target_id);
CREATE INDEX IF NOT EXISTS idx_edge_rows_file   ON edge_rows(file_id);

CREATE TRIGGER IF NOT EXISTS nodes_fts_ai AFTER INSERT ON nodes BEGIN
  INSERT INTO nodes_fts(rowid, name, symbol_uri) VALUES (new.id, new.name, new.symbol_uri);
END;

CREATE TRIGGER IF NOT EXISTS nodes_fts_ad AFTER DELETE ON nodes BEGIN
  INSERT INTO nodes_fts(nodes_fts, rowid, name, symbol_uri) VALUES ('delete', old.id, old.name, old.symbol_uri);
END;

CREATE TRIGGER IF NOT EXISTS object_members_fts_ai AFTER INSERT ON object_members BEGIN
  INSERT INTO object_members_fts(rowid, key_path, value_preview)
  VALUES (new.id, new.key_path, COALESCE(new.value_preview, ''));
END;

CREATE TRIGGER IF NOT EXISTS object_members_fts_ad AFTER DELETE ON object_members BEGIN
  INSERT INTO object_members_fts(object_members_fts, rowid, key_path, value_preview)
  VALUES ('delete', old.id, old.key_path, COALESCE(old.value_preview, ''));
END;
`;

export const SHARED_SCHEMA_SQL = TABLES_SQL + INDEXES_SQL;

/** Turns a finished bulk load into a complete store. */
export const FINISH_BULK_SQL = `
${INDEXES_SQL}
INSERT INTO nodes_fts(nodes_fts) VALUES ('rebuild');
INSERT INTO object_members_fts(object_members_fts) VALUES ('rebuild');
`;

export { TABLES_SQL };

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
