import { mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as nodeSqlite from "node:sqlite";
import { hashPathKey } from "./hash.js";
import { DELTA_CONTROL_SCHEMA_SQL, SHARED_SCHEMA_SQL, TABLES_SQL } from "./schema.js";

export interface SqliteStatement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

export interface SqliteDatabase {
  exec(queryText: string): void;
  prepare(queryText: string): SqliteStatement;
  close(): void;
}

type DatabaseCtor = new (
  location: string,
  options?: {
    open?: boolean;
    readOnly?: boolean;
    enableForeignKeyConstraints?: boolean;
    allowExtension?: boolean;
    timeout?: number;
  },
) => SqliteDatabase;

function getDatabaseCtor(): DatabaseCtor {
  const mod = nodeSqlite as unknown as Record<string, unknown>;
  const ctor = (mod["Database"] ?? mod["DatabaseSync"]) as DatabaseCtor | undefined;
  if (typeof ctor !== "function") {
    throw new Error("Node.js 22.5+ built-in 'node:sqlite' is required.");
  }
  return ctor;
}

/**
 * Detect WSL2 DrvFs / 9P cross-filesystem mounts (/mnt/<drive>/...) where
 * SQLite WAL shared memory (-shm) can deadlock or corrupt.
 */
export function isUnsafeWalMountPath(targetPath: string): boolean {
  const normalized = targetPath.replaceAll("\\", "/");
  return /^\/mnt\/[a-zA-Z](\/|$)/.test(normalized);
}

/**
 * Resolve the safe Kolid state root directory.
 * Defaults to `<gitCommonDir>/kolid/`, automatically falling back to
 * `$XDG_CACHE_HOME/kolid/<repo-hash>/` if on an unsafe WSL2 / network mount.
 */
export function resolveCacheRoot(
  repoRoot: string,
  gitCommonDir?: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { cacheRoot: string; usedFallback: boolean } {
  const preferred =
    gitCommonDir !== undefined
      ? join(resolve(gitCommonDir), "kolid")
      : join(resolve(repoRoot), ".kolid", "state");

  if (!isUnsafeWalMountPath(preferred) && !isUnsafeWalMountPath(repoRoot)) {
    return { cacheRoot: preferred, usedFallback: false };
  }

  const xdg =
    env["XDG_CACHE_HOME"] !== undefined && env["XDG_CACHE_HOME"].trim() !== ""
      ? env["XDG_CACHE_HOME"].trim()
      : join(homedir(), ".cache");

  const repoHash = hashPathKey(resolve(repoRoot));
  return {
    cacheRoot: join(xdg, "kolid", repoHash),
    usedFallback: true,
  };
}

/** A store that was cut short or overwritten. It only caches what the repository says, so it can be made again. */
export function isDamagedStore(error: unknown): boolean {
  return error instanceof Error && /database disk image is malformed|file is not a database|malformed database schema|disk I\/O error/.test(error.message);
}

export function removeStore(dbPath: string): void {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(dbPath + suffix, { force: true });
}

export function openWritableDb(dbPath: string, includeDeltaTables: boolean): SqliteDatabase {
  mkdirSync(dirname(dbPath), { recursive: true });
  try {
    return openForWriting(dbPath, includeDeltaTables);
  } catch (error) {
    if (!isDamagedStore(error)) throw error;
    removeStore(dbPath);
    return openForWriting(dbPath, includeDeltaTables);
  }
}

function openForWriting(dbPath: string, includeDeltaTables: boolean): SqliteDatabase {
  const Ctor = getDatabaseCtor();
  const db = new Ctor(dbPath, {
    readOnly: false,
    enableForeignKeyConstraints: true,
    allowExtension: false,
    timeout: 5000,
  });
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec("PRAGMA journal_mode = WAL;");
    // Kolid 0.3.1 and older kept edges in a table of that name. Nothing in such a store is usable.
    const old = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'edges'").get();
    if (old !== undefined) runImmediateTransaction(db, () => dropEverything(db));
    db.exec(SHARED_SCHEMA_SQL);
    if (includeDeltaTables) {
      db.exec(DELTA_CONTROL_SCHEMA_SQL);
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function dropEverything(db: SqliteDatabase): void {
  const drop = (type: "TRIGGER" | "VIEW" | "TABLE", where: string): void => {
    for (const row of db.prepare(`SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%' AND ${where}`).all(type.toLowerCase())) {
      db.exec(`DROP ${type} IF EXISTS "${String(row["name"])}";`);
    }
  };
  drop("TRIGGER", "1");
  drop("VIEW", "1");
  // A full-text table takes its shadow tables with it.
  drop("TABLE", "rootpage = 0");
  // Children first, or their foreign keys are checked against a missing parent.
  drop("TABLE", "name <> 'files'");
  drop("TABLE", "1");
}

/** Inside a transaction: an empty store without indexes, for a bulk load that ends with `FINISH_BULK_SQL`. */
export function startBulkLoad(db: SqliteDatabase): void {
  dropEverything(db);
  db.exec(TABLES_SQL);
}

/**
 * Open a Base Store read-only. NEVER uses `immutable=1` on live databases.
 */
export function openReadOnlyDb(dbPath: string): SqliteDatabase {
  const Ctor = getDatabaseCtor();
  const db = new Ctor(dbPath, {
    readOnly: true,
    enableForeignKeyConstraints: true,
    allowExtension: false,
    timeout: 5000,
  });
  db.exec("PRAGMA busy_timeout = 5000;");
  return db;
}

/** Read the store `meta` key/value table; stores written before it existed yield `{}`. */
export function readStoreMeta(db: SqliteDatabase): Record<string, string> {
  const hasTable = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
    .get();
  if (hasTable === undefined) return {};
  const out: Record<string, string> = {};
  for (const row of db.prepare("SELECT key, value FROM meta").all()) {
    out[String(row["key"])] = String(row["value"]);
  }
  return out;
}

/** `base_sha` recorded inside a Base Store, or `undefined` if absent or unreadable. */
export function readBaseStoreSha(dbPath: string): string | undefined {
  try {
    const db = openReadOnlyDb(dbPath);
    try {
      return readStoreMeta(db)["base_sha"];
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

/**
 * Execute a write transaction using BEGIN IMMEDIATE to prevent SQLITE_BUSY_SNAPSHOT.
 */
export function runImmediateTransaction<T>(db: SqliteDatabase, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE;");
  try {
    const result = fn();
    db.exec("COMMIT;");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // ignore rollback error if already aborted
    }
    throw err;
  }
}
