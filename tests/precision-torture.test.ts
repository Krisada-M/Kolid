import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBaseStore, UnifiedReadView } from "../packages/store/dist/index.js";
import { computeReverseImpact } from "../packages/analyze/dist/index.js";
import { LazyDomainRegistry } from "../packages/ingest/dist/index.js";
import { TsDomainProvider } from "../packs/ts/dist/index.js";
import { SqlDomainProvider, analyzeSqlSource, sqlFindingsToSarif } from "../packs/sql/dist/index.js";
import { evaluateRatchet } from "../packages/sarif/dist/index.js";

describe("Precision Torture Suite & SQL/RLS Cross-Boundary (Tickets #3 & #4)", () => {
  it("resolves duplicate names accurately (z_pricing vs a_discount) and rejects unimported calls", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kolid-precision-"));
    try {
      await mkdir(join(dir, "src"), { recursive: true });
      await writeFile(
        join(dir, "tsconfig.json"),
        JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@/*": ["src/*"] } } }),
        "utf8",
      );
      await writeFile(
        join(dir, "src/a_discount.ts"),
        "export function calculateTotal(x: number) { return x * 0.9; }\n",
        "utf8",
      );
      await writeFile(
        join(dir, "src/z_pricing.ts"),
        "export function calculateTotal(x: number) { return x * 1.07; }\n",
        "utf8",
      );
      await writeFile(
        join(dir, "src/checkout.ts"),
        [
          'import { calculateTotal } from "@/z_pricing";',
          "export function runCheckout(amount: number) {",
          "  return calculateTotal(amount);",
          "}",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        join(dir, "src/unimported.ts"),
        "export function broken() { return calculateTotal(10); }\n",
        "utf8",
      );

      const registry = new LazyDomainRegistry();
      registry.registerEager(new TsDomainProvider());

      const baseDbPath = join(dir, ".kolid", "base.db");
      await buildBaseStore({
        repoRoot: dir,
        baseDbPath,
        extractFile: (ctx) => registry.extractFile(ctx),
      });

      const view = new UnifiedReadView(baseDbPath);
      try {
        const zImpact = computeReverseImpact(view, "ts://src/z_pricing.ts#calculateTotal");
        const aImpact = computeReverseImpact(view, "ts://src/a_discount.ts#calculateTotal");

        assert.equal(zImpact.hops.length, 1);
        assert.equal(zImpact.hops[0]?.sourceUri, "ts://src/checkout.ts#runCheckout");
        // a_discount must NOT receive false edges from checkout or unimported.ts
        assert.equal(aImpact.hops.length, 0);
        assert.equal(aImpact.risk, "UNKNOWN");
      } finally {
        view.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("links TS raw SQL to Postgres tables and catches missing RLS (db-rls-missing-env)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kolid-sql-rls-"));
    try {
      await mkdir(join(dir, "migrations"), { recursive: true });
      await mkdir(join(dir, "src"), { recursive: true });

      const migrationSql = [
        "CREATE TABLE invoices (",
        "  id uuid PRIMARY KEY,",
        "  tenant_id uuid NOT NULL,",
        "  amount integer NOT NULL",
        ");",
      ].join("\n");

      await writeFile(join(dir, "migrations/001_invoices.sql"), migrationSql, "utf8");
      await writeFile(
        join(dir, "src/invoices.ts"),
        [
          "export async function listInvoices(db: any) {",
          "  return db.query('SELECT id, amount FROM invoices');",
          "}",
        ].join("\n"),
        "utf8",
      );

      // 1. Verify SARIF Ratchet catches missing RLS on tenant_id table
      const sqlAudit = analyzeSqlSource({
        repoRoot: dir,
        relativePath: "migrations/001_invoices.sql",
        sourceText: migrationSql,
        sizeBytes: Buffer.byteLength(migrationSql),
      });
      assert.equal(sqlAudit.findings.length, 1);
      assert.equal(sqlAudit.findings[0]?.ruleId, "kolid/sql-missing-rls");

      const sarifLog = sqlFindingsToSarif(sqlAudit.findings);
      const ratchet = evaluateRatchet([sarifLog], undefined);
      assert.equal(ratchet.shouldBlock, true);
      assert.equal(ratchet.blockingFindings.length, 1);

      // 2. Verify Cross-Boundary Impact from SQL table back to TS handler
      const registry = new LazyDomainRegistry();
      registry.registerEager(new TsDomainProvider());
      registry.registerEager(new SqlDomainProvider());

      const baseDbPath = join(dir, ".kolid", "base.db");
      await buildBaseStore({
        repoRoot: dir,
        baseDbPath,
        extractFile: (ctx) => registry.extractFile(ctx),
      });

      const view = new UnifiedReadView(baseDbPath);
      try {
        const impact = computeReverseImpact(view, "sql://table/invoices");
        assert.equal(impact.hops.length, 1);
        assert.equal(impact.hops[0]?.sourceUri, "ts://src/invoices.ts#listInvoices");
        assert.equal(impact.hops[0]?.provenance, "cross_boundary_exact");
        assert.equal(impact.risk, "HIGH");
      } finally {
        view.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
