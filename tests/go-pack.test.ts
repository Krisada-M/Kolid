import assert from "node:assert/strict";
import { test } from "node:test";
import { createDefaultDomainRegistry } from "../packages/cli/dist/commands/index-cmd.js";
import { validateKolidConfig } from "../packages/harness/dist/index.js";

function file(relativePath: string, sourceText: string) {
  return { repoRoot: ".", relativePath, sourceText, sizeBytes: Buffer.byteLength(sourceText) };
}

test("Go domain stays unloaded until it sees an exact Go filename", async () => {
  const registry = await createDefaultDomainRegistry();
  assert.equal(await registry.extractFile(file("web/notgo.mod", "module nope")), undefined);
  assert.equal(await registry.extractFile(file("README.md", "go")), undefined);
  await registry.extractFile(file("index.ts", "export const value = 1;"));
  assert.equal(registry.getLoadedProviderIds().includes("go"), false);

  const module = await registry.extractFile(file("some/go.mod", "// module ignored\nmodule example.com/team/service\n\ngo 1.23\n"));
  assert.ok(module);
  assert.equal(registry.getLoadedProviderIds().includes("go"), true);
  assert.deepEqual(module.nodes.map(({ symbolUri, kind, startLine }) => ({ symbolUri, kind, startLine })), [
    { symbolUri: "go-mod://example.com/team/service", kind: "go_module", startLine: 2 },
  ]);
  assert.equal(validateKolidConfig({ version: 1, domains: { go: true } }).valid, true);
});

test("Go emits declarations, imports and exact literal edges with function attribution", async () => {
  const registry = await createDefaultDomainRegistry();
  const result = await registry.extractFile(file("src/service.go", [
    "package service",
    'import "os"',
    "import (", '\t"database/sql"', '\tlog "example.com/log"', ")",
    "type Store struct{}", "type Reader interface{}", "type Other struct{}",
    "func nativeFetch()",
    "func Fetch(db *sql.DB) {",
    '  db.Query(`SELECT * FROM users JOIN teams ON true`)',
    '  db.QueryContext(ctx, "SELECT * FROM accounts FOR UPDATE SKIP LOCKED")',
    '  os.Getenv(',
    '    "APP_ENV",',
    '  )',
    '  // db.Exec("DELETE FROM fake")',
    '  client.Query("SELECT * FROM not_a_database")',
    '  db.Query("SELECT * FROM " + table)',
    '  _ = `os.Getenv("NOT_CODE")`',
    "}",
    'var global = os.Getenv("GLOBAL_ENV")',
    "func (s *Store) Save(db *sql.DB) {",
    '  db.ExecContext(ctx, "UPDATE jobs SET active=true")',
    "}",
    "func (o Other) Save() {}",
  ].join("\n")));
  assert.ok(result);
  const nodes = result.nodes;
  for (const [name, kind] of [["Fetch", "function"], ["Save", "method"], ["Store", "struct"], ["Reader", "interface"]]) {
    assert.ok(nodes.some((node) => node.name === name && node.kind === kind), `${name} ${kind}`);
  }
  const feature = nodes.find((node) => node.name === "Fetch");
  const native = nodes.find((node) => node.name === "nativeFetch");
  assert.ok(native);
  assert.equal(native.startLine, native.endLine);
  const saves = nodes.filter((node) => node.name === "Save");
  assert.equal(new Set(saves.map((node) => node.symbolUri)).size, 2);
  const imports = result.edges.filter((edge) => edge.kind === "imports").map((edge) => edge.targetUri);
  assert.equal(imports.length, 3);
  for (const name of ["os", "database/sql", "example.com/log"]) {
    assert.ok(imports.some((uri) => uri.endsWith(`://${name}`)), name);
  }
  // 0.95 marks a call on a known *sql.DB; other SQL literals link with less confidence.
  const literalEdges = result.edges.filter((edge) => edge.confidence >= 0.95 && /^cross/.test(edge.provenance) && edge.kind !== "reads_column");
  assert.equal(result.edges.find((edge) => edge.targetUri === "sql://table/not_a_database")?.confidence, 0.9);
  assert.deepEqual(literalEdges.map((edge) => edge.targetUri).sort(), [
    "env://APP_ENV", "env://GLOBAL_ENV", "sql://table/accounts", "sql://table/jobs", "sql://table/teams", "sql://table/users",
  ]);
  assert.ok(literalEdges.every((edge) => edge.confidence >= 0.9));
  assert.equal(literalEdges.find((edge) => edge.targetUri === "env://APP_ENV")?.sourceUri, feature?.symbolUri);
  assert.equal(literalEdges.find((edge) => edge.targetUri === "env://GLOBAL_ENV")?.sourceUri, "file://src/service.go");
  assert.equal(literalEdges.find((edge) => edge.targetUri === "sql://table/jobs")?.sourceUri, saves[0]?.symbolUri);
});

test("Go indexes grouped and generic declarations without yielding function-type symbols", async () => {
  const registry = await createDefaultDomainRegistry();
  const source = [
    "package example",
    "type (", "  Store struct {}; Reader interface {}", "  Alias = Store", ")",
    "type Box[T interface{ ~int }] struct { field T }",
    "func Fetch[T interface{ ~int }](v T) T { return v }",
    "func (b Box[T]) Get() T { return b.field }",
    "func Make() func() { return func() {} }",
    "type Callback func()",
  ].join("\n");
  const result = await registry.extractFile(file("sample.go", source));
  assert.ok(result);
  assert.deepEqual(result.nodes.map(({ name, kind }) => [name, kind]), [
    ["Store", "struct"], ["Reader", "interface"], ["Box", "struct"],
    ["Fetch", "function"], ["Get", "method"], ["Make", "function"],
  ]);
});

test("Go exact SQL edges skip CTE aliases but retain real tables", async () => {
  const registry = await createDefaultDomainRegistry();
  const source = [
    "package example",
    'import "database/sql"',
    "func query(db *sql.DB) {",
    '  db.Query(`WITH RECURSIVE recent AS (SELECT * FROM jobs),',
    '    next AS (SELECT * FROM recent JOIN teams ON true)',
    '    SELECT * FROM next`)',
    '  db.Query(`SELECT * FROM public.recent`)',
    "}",
  ].join("\n");
  const result = await registry.extractFile(file("sample.go", source));
  assert.ok(result);
  assert.deepEqual(result.edges.filter((e) => e.provenance === "cross_boundary_exact" && e.confidence >= 0.95 && e.kind !== "reads_column")
    .map((e) => e.targetUri).sort(), ["sql://table/jobs", "sql://table/recent", "sql://table/teams"]);
  assert.equal(result.edges.filter((e) => e.targetUri === "sql://table/recent" && e.kind === "reads_table").length, 1);
});

test("Go SQL CTE names stay in their query scope", async () => {
  const registry = await createDefaultDomainRegistry();
  const result = await registry.extractFile(file("nested.go", [
    "package example",
    'import "database/sql"',
    "func query(db *sql.DB) {",
    "  db.Query(`SELECT * FROM jobs WHERE EXISTS (WITH jobs AS (SELECT * FROM teams) SELECT * FROM jobs)`)",
    "  db.Query(`SELECT * FROM jobs; WITH jobs AS (SELECT * FROM users) SELECT * FROM jobs`)",
    "  db.Query(`WITH jobs AS (SELECT * FROM jobs) SELECT * FROM jobs`)",
    "  db.Query(`WITH visible AS (SELECT * FROM later), later AS (SELECT * FROM teams) SELECT * FROM visible`)",
    "  db.Exec(`INSERT INTO audit (id) VALUES (1)`)",
    "}",
  ].join("\n")));
  assert.ok(result);
  assert.deepEqual(result.edges.filter((e) => e.provenance === "cross_boundary_exact" && e.confidence >= 0.95 && e.kind !== "reads_column")
    .map((e) => e.targetUri).sort(), [
    "sql://table/audit", "sql://table/jobs", "sql://table/jobs", "sql://table/jobs",
    "sql://table/later", "sql://table/teams", "sql://table/teams", "sql://table/users",
  ]);
});

test("Go literal edges require imported and unshadowed receivers", async () => {
  const registry = await createDefaultDomainRegistry();
  const result = await registry.extractFile(file("receivers.go", [
    "package example",
    'import "os"',
    'import "database/sql"',
    "func good(db *sql.DB) {",
    '  os.Getenv("GOOD")',
    '  db.Query("SELECT * FROM good")',
    '  svc.db.Query("SELECT * FROM selector")',
    "}",
    "func shadowed(os *client, db *client) {",
    '  os.Getenv("SHADOW")',
    '  db.Query("SELECT * FROM shadow")',
    "}",
    "func reassigned(db *sql.DB) {",
    "  db = other",
    '  db.Query("SELECT * FROM reassigned")',
    "}",
    "func local(db *sql.DB) {",
    "  os := client{}",
    '  os.Getenv("LOCAL")',
    '  db.Query("SELECT * FROM local")',
    "}",
    "func (os *client) method() {",
    '  os.Getenv("RECEIVER")',
    "}",
    "func nested(db *sql.DB) {",
    "  func(db *client) {",
    '    db.Query("SELECT * FROM nested")',
    "  }(nil)",
    "}",
    "func opened() {",
    '  db, err := sql.Open("driver", "")',
    '  if err == nil { db.Query("SELECT * FROM opened") }',
    "}",
    "func declared() {",
    '  var db *sql.Tx',
    '  db.Exec("UPDATE declared SET active = true")',
    "}",
  ].join("\n")));
  assert.ok(result);
  assert.deepEqual(result.edges.filter((e) => e.provenance === "cross_boundary_exact" && e.confidence >= 0.95 && e.kind !== "reads_column")
    .map((e) => e.targetUri).sort(), [
    "env://GOOD", "sql://table/declared", "sql://table/good", "sql://table/local", "sql://table/opened",
  ]);
});

