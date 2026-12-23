import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { analyzeQuery, looksLikeSql, schemaEdges } from "../packs/sql/dist/index.js";

const columns = (sql: string) =>
  [...new Set(analyzeQuery(sql).columns.map((c) => `${c.table}.${c.column}${c.certain ? "" : "?"}`))].sort();
const tables = (sql: string) => [...analyzeQuery(sql).tables.keys()].sort();

describe("query analysis", () => {
  it("resolves aliases, joins and quoted names", () => {
    assert.deepEqual(columns('SELECT i.id, c."Name" FROM public.invoices AS i JOIN customers c ON c.id = i.customer_id'), [
      "customers.id", "customers.name", "invoices.customer_id", "invoices.id",
    ]);
  });
  it("takes {name: Type} for a parameter, as ClickHouse does", () => {
    assert.deepEqual(columns("SELECT a FROM t WHERE b = {traceId: String} AND c IN ({ids: Array(String)})"), ["t.a", "t.b", "t.c"]);
  });
  it("is unsure about an unqualified column in a join", () => {
    assert.deepEqual(columns("SELECT amount FROM invoices i JOIN customers c ON c.id = i.id"), [
      "customers.amount?", "customers.id", "invoices.amount?", "invoices.id",
    ]);
  });
  it("reads INSERT, UPSERT, UPDATE and DELETE", () => {
    assert.deepEqual(columns("INSERT INTO t (a, b) VALUES ($1, $2) ON CONFLICT (a) DO UPDATE SET b = EXCLUDED.b RETURNING id"), ["t.a", "t.b", "t.id"]);
    assert.deepEqual(columns("INSERT INTO t (a) SELECT x.b FROM x"), ["t.a", "x.b"]);
    assert.deepEqual(columns("UPDATE t SET a = a + 1 WHERE id = ?"), ["t.a", "t.id"]);
    assert.deepEqual(columns("DELETE FROM t WHERE id = :id"), ["t.id"]);
  });
  it("does not take a CTE, a function, a cast or a string for a table or column", () => {
    const sql = "WITH recent AS (SELECT id FROM jobs) SELECT count(id), EXTRACT(epoch FROM created_at)::bigint, 'amount' FROM recent, generate_series(1, 3) g";
    assert.deepEqual(tables(sql), ["jobs"]);
    assert.deepEqual(columns(sql), ["jobs.id"]);
  });
  it("keeps a subquery's columns apart from the outer query's", () => {
    assert.deepEqual(columns("SELECT a.x FROM a WHERE a.id IN (SELECT b.a_id FROM b)"), ["a.id", "a.x", "b.a_id"]);
  });
  it("does not mistake prose for SQL", () => {
    assert.equal(looksLikeSql("Select a user from the list", false), false);
    assert.equal(looksLikeSql("select id from users where 1=1", true), true);
    assert.equal(looksLikeSql("UPDATE your profile", false), false);
  });
});

describe("schema history", () => {
  const events = (sql: string, file = "migrations/1.sql") =>
    schemaEdges(file, sql).map((e) => `${e.kind === "removes" ? "-" : "+"}${e.targetUri.slice("sql://table/".length)}`);
  it("follows create, alter, rename and drop", () => {
    assert.deepEqual(events("CREATE TABLE IF NOT EXISTS s.t (id int PRIMARY KEY, price numeric(10,2) DEFAULT 0, UNIQUE (id));"), ["+t", "+t.id", "+t.price"]);
    assert.deepEqual(events("ALTER TABLE t ADD COLUMN IF NOT EXISTS a int, DROP COLUMN b CASCADE, DROP CONSTRAINT c, ALTER COLUMN d DROP DEFAULT;"), ["+t.a", "-t.b"]);
    assert.deepEqual(events("ALTER TABLE t RENAME COLUMN a TO b; ALTER TABLE t RENAME TO u; ALTER TABLE t RENAME CONSTRAINT x TO y;"), ["-t.a", "+t.b", "-t", "+u"]);
    assert.deepEqual(events("DROP TABLE IF EXISTS a, b CASCADE;"), ["-a", "-b"]);
  });
  it("ignores rollbacks and function bodies", () => {
    assert.deepEqual(events("-- +goose Up\nALTER TABLE t ADD a int;\n-- +goose Down\nALTER TABLE t DROP COLUMN a;"), ["+t.a"]);
    assert.deepEqual(events("DROP TABLE t;", "migrations/1.down.sql"), []);
    assert.deepEqual(events("CREATE FUNCTION f() RETURNS void AS $$ DROP TABLE t; $$ LANGUAGE sql;"), []);
  });
});

describe("Contract Gate", () => {
  const BASE = {
    "kolid.json": JSON.stringify({ version: 1, baseRef: "main", domains: {}, contracts: true }),
    "migrations/001_init.sql": "CREATE TABLE invoices (\n  id uuid PRIMARY KEY,\n  amount integer NOT NULL\n);\nCREATE TABLE refunds (id uuid, amount integer);\n",
    "src/invoices.ts": [
      "export const list = (db: any) => db.query('SELECT id, amount FROM invoices');",
      "export const count = (db: any) => db.query('SELECT count(id) FROM invoices');",
      "export const refunds = (db: any) => db.query(`SELECT amount\n  FROM refunds`);",
      "export const all = (db: any) => db.query('SELECT * FROM invoices');",
      "export const dynamic = (db: any, t: string) => db.query(`SELECT amount FROM ${t}`);",
    ].join("\n") + "\n",
    "go/store.go": 'package store\n\nfunc Total(c Conn) error {\n\treturn c.Exec(ctx, `\n\t\tSELECT sum(amount)\n\t\tFROM invoices`)\n}\n',
    "rust/src/lib.rs": 'pub async fn mark_paid(pool: &PgPool) {\n    sqlx::query!(\n        r#"UPDATE invoices SET amount = 0 WHERE id = $1"#).execute(pool).await;\n}\n',
    "queries/invoices.sql": "-- name: GetTotal :one\nSELECT sum(amount) FROM invoices;\n\n-- name: GetIds :many\nSELECT id FROM invoices;\n",
  };

  function repo(t: TestContext) {
    const root = mkdtempSync(join(tmpdir(), "kolid-contract-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    for (const [path, text] of Object.entries(BASE)) write(path, text);
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root, stdio: "pipe" });
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-qm", "base");
    const kolid = (...args: string[]) =>
      spawnSync(process.execPath, [resolve("packages/cli/dist/bin.js"), ...args], {
        cwd: root, encoding: "utf8", input: JSON.stringify({ cwd: root, session_id: `${Math.random()}` }),
        env: { ...process.env, CLAUDE_PROJECT_DIR: "", XDG_CACHE_HOME: join(root, ".git", "cache"), NODE_NO_WARNINGS: "1" },
      });
    /** `file:line` of every blocking finding. */
    const blocked = () => [...kolid("check").stderr.matchAll(/contract-removed at (\S+)/g)].map((m) => m[1]);
    return { write, git, kolid, blocked };
  }

  it("blocks each query that still uses a dropped column, in every language, and no other", (t) => {
    const r = repo(t);
    assert.deepEqual(r.blocked(), []);
    r.write("migrations/002_drop.sql", "ALTER TABLE invoices DROP COLUMN amount;\n");
    assert.deepEqual(r.blocked(), ["go/store.go:5", "queries/invoices.sql:2", "rust/src/lib.rs:3", "src/invoices.ts:1"]);
    const stop = r.kolid("hook", "stop");
    assert.equal(stop.status, 2);
    assert.match(stop.stderr, /Total still uses invoices\.amount, removed at migrations\/002_drop\.sql:1/);
    const diff = r.kolid("diff").stdout;
    assert.match(diff, /UNKNOWN src\/invoices\.ts:5 \S+#all /);
    assert.doesNotMatch(diff, /#dynamic|#refunds|#count/);
  });

  it("blocks an ORM schema that still lists a dropped column", (t) => {
    const r = repo(t);
    r.write("prisma/schema.prisma", [
      "model Invoice {",
      "  id     String   @id",
      '  total  Int?     @map("amount") // amount in cents',
      "  state  State",
      "  refund Refund[]",
      '  @@map("invoices")',
      "}",
      "enum State {",
      "  OPEN",
      "}",
    ].join("\n"));
    r.write("src/schema.ts", [
      'import { pgTable, uuid, integer } from "drizzle-orm/pg-core";',
      'export const invoices = pgTable("invoices", {',
      '  id: uuid("id").primaryKey(),',
      '  total: integer("amount").notNull().default(0),',
      "});",
      'export const byCallback = pgTable("invoices", (t) => ({ amount: t.integer() }));',
    ].join("\n"));
    r.write("rust/src/schema.rs", "diesel::table! {\n    use diesel::sql_types::*;\n    invoices (id) {\n        id -> Uuid,\n        #[sql_name = \"amount\"]\n        total -> Nullable<Int4>,\n    }\n}\n");
    assert.deepEqual(r.blocked(), []);
    r.write("migrations/002_drop.sql", "ALTER TABLE invoices DROP COLUMN amount;\n");
    const orm = r.blocked().filter((b) => /schema/.test(b ?? ""));
    assert.deepEqual(orm, ["prisma/schema.prisma:3", "rust/src/schema.rs:6", "src/schema.ts:4", "src/schema.ts:6"]);
  });

  it("only warns about a Drizzle column whose database name is not written down", (t) => {
    const r = repo(t);
    r.write("migrations/002_more.sql", "ALTER TABLE invoices ADD COLUMN paid_at date;\nALTER TABLE invoices DROP COLUMN paid_at;\n");
    r.write("src/schema.ts", 'export const invoices = pgTable("invoices", { paidAt: date() });\n');
    assert.deepEqual(r.blocked(), []);
    assert.match(r.kolid("diff").stdout, /UNKNOWN src\/schema\.ts:1/);
  });

  it("keeps histories in directories such as v2_migrations apart", (t) => {
    const r = repo(t);
    r.write("v2_migrations/001/up.sql", "ALTER TABLE invoices ADD COLUMN amount text;\n");
    r.write("migrations/002_drop.sql", "ALTER TABLE invoices DROP COLUMN amount;\n");
    assert.deepEqual(r.blocked(), []);
  });

  it("treats a rename as a removal and accepts work that updates every query", (t) => {
    const r = repo(t);
    r.write("migrations/002_rename.sql", "ALTER TABLE invoices RENAME COLUMN amount TO cents;\n");
    assert.equal(r.blocked().length, 4);
    for (const file of ["go/store.go", "queries/invoices.sql", "rust/src/lib.rs", "src/invoices.ts"] as const) {
      r.write(file, BASE[file].replaceAll("amount", "cents").replace("cents\n  FROM refunds", "amount\n  FROM refunds"));
    }
    assert.deepEqual(r.blocked(), []);
  });

  it("follows later migrations, whatever their number of digits", (t) => {
    const r = repo(t);
    r.write("migrations/2_drop.sql", "ALTER TABLE invoices DROP COLUMN amount;\n");
    r.write("migrations/10_again.sql", "ALTER TABLE invoices ADD COLUMN amount bigint;\n");
    assert.deepEqual(r.blocked(), []);
  });

  it("only warns about a script that drops something its history never made", (t) => {
    const r = repo(t);
    r.write("scripts/cleanup/old.sql", "DROP TABLE legacy_jobs;\n");
    r.write("src/legacy.ts", "export const q = 'SELECT id FROM legacy_jobs';\n");
    assert.deepEqual(r.blocked(), []);
    assert.match(r.kolid("diff").stdout, /UNKNOWN src\/legacy\.ts:1/);
  });

  it("only warns when another history still defines the table", (t) => {
    const r = repo(t);
    r.write("other/db/001.sql", "CREATE TABLE invoices (id uuid, amount int);\n");
    r.write("migrations/002_drop.sql", "DROP TABLE invoices;\n");
    assert.deepEqual(r.blocked(), []);
    assert.match(r.kolid("diff").stdout, /UNKNOWN go\/store\.go/);
  });

  it("only warns when a second database has a table of that name", (t) => {
    const r = repo(t);
    r.write("analytics/db/001.sql", "CREATE TABLE invoices (id uuid);\n");
    r.write("migrations/002_drop.sql", "ALTER TABLE invoices DROP COLUMN amount;\n");
    assert.deepEqual(r.blocked(), []);
    assert.match(r.kolid("diff").stdout, /UNKNOWN go\/store\.go/);
  });

  it("does not take a test fixture for a second database", (t) => {
    const r = repo(t);
    r.write("backend/tests/fixtures/base.sql", "CREATE TABLE invoices (id uuid);\n");
    r.write("migrations/002_drop.sql", "ALTER TABLE invoices DROP COLUMN amount;\n");
    assert.equal(r.blocked().length, 4);
  });

  it("is not misled by a schema dump, a second database that drops it too, or tests of the migrations", (t) => {
    const r = repo(t);
    r.write("schema.sql", "CREATE TABLE invoices (id uuid, amount int);\n");
    r.write("migrations/002_drop.sql", "ALTER TABLE invoices DROP COLUMN amount;\n");
    r.write("migrations/drop_test.go", "package m\n\nconst q = `SELECT amount FROM invoices`\n");
    assert.equal(r.blocked().length, 4);
  });

  it("blocks new code that uses something removed long ago", (t) => {
    const r = repo(t);
    r.write("migrations/002_drop.sql", "ALTER TABLE refunds DROP COLUMN amount;\n");
    r.write("src/new.ts", "export const q = 'SELECT amount FROM refunds';\n");
    assert.ok(r.blocked().includes("src/new.ts:1"));
  });

  it("blocks code that needs a variable the env template no longer lists", (t) => {
    const r = repo(t);
    const template = "# Needed\nAPI_KEY=\nREGION=eu\n# DEBUG=1\nPORT=1\nTOKEN=\n";
    r.write(".env.example", template);
    r.write("src/env.ts", [
      "export const key = process.env.API_KEY!;",
      'export const region = process.env.REGION ?? "eu";',
      'export const debug = process.env["DEBUG"] as string;',
      "export const { PORT = 3000 } = process.env;",
      "export const token = () => { if (process.env.TOKEN) return process.env.TOKEN!.trim(); };",
    ].join("\n"));
    r.write("rust/src/env.rs", 'fn a() {\n    let k = std::env::var("API_KEY").unwrap();\n    let r = std::env::var("REGION").unwrap_or_default();\n}\n');
    r.git("add", "-A");
    r.git("commit", "-qm", "env");
    r.kolid("index");
    assert.deepEqual(r.blocked(), []);
    r.write(".env.example", "OTHER=1\n");
    assert.deepEqual(r.blocked(), ["rust/src/env.rs:2", "src/env.ts:1", "src/env.ts:3"]);
    const diff = r.kolid("diff").stdout;
    for (const line of [2, 4, 5]) assert.match(diff, new RegExp(`UNKNOWN src/env\\.ts:${line} `));
    r.write("apps/web/.env.example", template);
    assert.deepEqual(r.blocked(), []);
  });

  it("warns about calls to an endpoint the API document dropped", (t) => {
    const r = repo(t);
    const yaml = (paths: string) => `openapi: 3.0.0\nservers:\n  - url: https://x.dev/api\npaths:\n${paths}`;
    const users = "  /users/{id}:\n    parameters:\n      - name: id\n    get:\n      summary: 'a: b'\n    delete: {}\n";
    const json = (paths: object) => JSON.stringify({ openapi: "3.0.0", paths }, null, 2);
    r.write("docs/openapi.yaml", yaml(`${users}  /jobs:\n    get:\n      x: y\n`));
    r.write("docs/admin.json", json({ "/admin": { post: {} }, "/ok": { get: {} } }));
    r.write("src/client.ts", [
      "export const get = (id: string) => fetch(`/api/users/${id}?full=1`);",
      'export const del = (id: string) => fetch(`/api/users/${id}`, { method: "DELETE" });',
      "export const far = (id: string) => fetch(`${BASE}/users/${id}`);",
      'export const typed = () => client.GET("/users/{id}");',
      'export const admin = () => axios.post("/admin");',
      'app.get("/jobs", handler);',
    ].join("\n"));
    r.git("add", "-A");
    r.git("commit", "-qm", "api");
    r.kolid("index");
    r.write("docs/openapi.yaml", yaml("  /users/{key}:\n    delete: {}\n"));
    r.write("docs/admin.json", json({ "/ok": { get: {} } }));
    assert.deepEqual(r.blocked(), []);
    const warned = [...r.kolid("diff").stdout.matchAll(/UNKNOWN src\/client\.ts:(\d)/g)].map((m) => m[1]);
    assert.deepEqual(warned, ["1", "3", "4", "5"]);
  });

  it("only warns about a config key that left config/*.json", (t) => {
    const r = repo(t);
    r.write("config/default.json", JSON.stringify({ db: { host: "a", port: 1 } }));
    r.write("src/config.ts", 'import config from "config";\nexport const port = config.get("db.port");\nexport const host = config.get("db.host");\n');
    r.git("add", "-A");
    r.git("commit", "-qm", "config");
    r.kolid("index");
    r.write("config/default.json", JSON.stringify({ db: { host: "a" } }));
    assert.deepEqual(r.blocked(), []);
    const diff = r.kolid("diff").stdout;
    assert.match(diff, /UNKNOWN src\/config\.ts:2 /);
    assert.doesNotMatch(diff, /config\.ts:3/);
  });
});
