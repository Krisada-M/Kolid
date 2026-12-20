import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildBaseStore,
  pruneBaseSnapshotsLru,
} from "../packages/store/dist/index.js";
import {
  extractFromScipDocument,
  LazyDomainRegistry,
} from "../packages/ingest/dist/index.js";
import { computeCoChangeFromCommitList, detectCycles } from "../packages/analyze/dist/index.js";
import { UnifiedReadView } from "../packages/store/dist/index.js";
import { TsDomainProvider } from "../packs/ts/dist/index.js";
import { diffOpenApiSpecs } from "../packs/json/dist/index.js";
import { evaluateUserPromptHook } from "../packages/harness/dist/user-prompt-hook.js";
import { findRelevantLearnings } from "../packages/harness/dist/learnings.js";
import { startStatelessMcpHttpServer } from "../packages/mcp/dist/index.js";

describe("Kolid Production-Grade Capabilities (v1.0)", () => {
  it("SCIP Sweep-Line synthesizes exact call edges & namespaces local N", () => {
    const res = extractFromScipDocument(
      {
        relativePath: "src/billing.ts",
        symbols: [
          { symbol: "scip-ts npm pkg 1.0 src/billing.ts/charge().", displayName: "charge" },
          { symbol: "scip-ts npm pkg 1.0 src/tax.ts/calcTax().", displayName: "calcTax" },
        ],
        occurrences: [
          {
            symbol: "scip-ts npm pkg 1.0 src/billing.ts/charge().",
            range: [0, 16, 22],
            enclosingRange: [0, 0, 5, 1],
            symbolRoles: 0x1,
          },
          {
            symbol: "local 0",
            range: [1, 8, 12],
            symbolRoles: 0x1,
          },
          {
            symbol: "scip-ts npm pkg 1.0 src/tax.ts/calcTax().",
            range: [2, 10, 17],
            symbolRoles: 0x0,
          },
        ],
      },
      "ts",
      () => "function",
    );

    const localNode = res.nodes.find((n) => n.symbolUri === "src/billing.ts::local 0");
    assert.ok(localNode, "local 0 must be namespaced by file path");
    assert.equal(res.edges.length, 1);
    assert.equal(res.edges[0]?.sourceUri, "scip-ts npm pkg 1.0 src/billing.ts/charge().");
    assert.equal(res.edges[0]?.targetUri, "scip-ts npm pkg 1.0 src/tax.ts/calcTax().");
    assert.equal(res.edges[0]?.provenance, "scip_exact");
  });

  it("mines temporal co-change coupling while filtering bulk commits > 50 files", () => {
    const bulkCommit = Array.from({ length: 60 }, (_, i) => `src/f${i}.ts`);
    const commits = [
      ["src/auth.ts", "migrations/001_users.sql"],
      ["src/auth.ts", "migrations/001_users.sql"],
      ["src/auth.ts", "migrations/001_users.sql", "src/session.ts"],
      bulkCommit,
    ];
    const report = computeCoChangeFromCommitList(commits, { maxFilesPerCommit: 50 });
    assert.equal(report.analyzedCommits, 3);
    assert.equal(report.skippedBulkCommits, 1);
    assert.equal(report.pairs[0]?.coChangeCount, 3);
    assert.equal(report.pairs[0]?.couplingRatio, 1);
  });

  it("detects OpenAPI breaking changes (removed path/method & new required param)", () => {
    const baseSpec = JSON.stringify({
      openapi: "3.1.0",
      paths: {
        "/orders": { get: { parameters: [] }, post: { parameters: [] } },
        "/legacy": { get: {} },
      },
    });
    const headSpec = JSON.stringify({
      openapi: "3.1.0",
      paths: {
        "/orders": {
          get: { parameters: [{ name: "tenantId", required: true }] },
        },
      },
    });
    const changes = diffOpenApiSpecs(baseSpec, headSpec);
    const rules = changes.map((c) => c.ruleId).sort();
    assert.deepEqual(rules, [
      "kolid/openapi-method-removed",
      "kolid/openapi-path-removed",
      "kolid/openapi-required-param-added",
    ]);
  });

  it("enforces Strength Gate & Novelty Gate in UserPromptSubmit hook", () => {
    const seen = new Set<string>();
    const lookup = () => [
      { segment: "ratchet", symbolUri: "ts://packages/sarif/src/ratchet.ts#evaluateRatchet", filePath: "packages/sarif/src/ratchet.ts", kind: "function" },
    ];

    const first = evaluateUserPromptHook("Check evaluateRatchet logic", lookup, { seenSymbolUris: seen });
    assert.equal(first.injectedPointers.length, 1);
    assert.match(first.stdout, /evaluateRatchet/);

    // Second identical prompt in same session -> suppressed by Novelty Gate
    const second = evaluateUserPromptHook("Check evaluateRatchet again", lookup, { seenSymbolUris: seen });
    assert.equal(second.injectedPointers.length, 0);
    assert.equal(second.stdout, "");

    // System notification -> ignored
    const sys = evaluateUserPromptHook("<system-reminder>ping</system-reminder>", lookup, { seenSymbolUris: new Set() });
    assert.equal(sys.stdout, "");
  });

  it("loads relevant Synthetic Scars from .kolid/learnings/ anchored to symbol_uri", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kolid-learnings-"));
    try {
      await mkdir(join(dir, ".kolid", "learnings"), { recursive: true });
      await writeFile(
        join(dir, ".kolid", "learnings", "fts5-delete.md"),
        [
          "touches: packages/store/src/writer.ts, ts://packages/store/src/writer.ts#deleteFileArtifacts",
          "Wound: Direct DELETE on external-content FTS5 threw SQLITE_ERROR.",
          "Trap: Assuming FTS5 virtual tables support standard DELETE statements.",
          "Reflex: Always use AFTER DELETE triggers with VALUES('delete', old.id, ...).",
        ].join("\n"),
        "utf8",
      );

      const hits = await findRelevantLearnings(dir, ["packages/store/src/writer.ts"]);
      assert.equal(hits.length, 1);
      assert.match(hits[0]?.reflex ?? "", /AFTER DELETE triggers/);

      const miss = await findRelevantLearnings(dir, ["packages/cli/src/bin.ts"]);
      assert.equal(miss.length, 0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("serves Stateless Streamable HTTP MCP on localhost and prunes LRU base snapshots", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kolid-http-mcp-"));
    try {
      await mkdir(join(dir, "src"), { recursive: true });
      await mkdir(join(dir, "cache", "bases"), { recursive: true });
      await writeFile(join(dir, "src/a.ts"), 'import { b } from "./b"; export function a() { return b(); }\n', "utf8");
      await writeFile(join(dir, "src/b.ts"), 'import { a } from "./a"; export function b() { return a(); }\n', "utf8");

      const registry = new LazyDomainRegistry();
      registry.registerEager(new TsDomainProvider());
      const baseDbPath = join(dir, "cache", "bases", "base-111111111111.db");
      await buildBaseStore({
        repoRoot: dir,
        baseDbPath,
        extractFile: (ctx) => registry.extractFile(ctx),
      });

      // Verify Tarjan SCC detects the a <-> b cycle
      const view = new UnifiedReadView(baseDbPath);
      const cycles = detectCycles(view, "imports");
      view.close();
      assert.equal(cycles.length, 1);

      // Start Stateless HTTP MCP server on ephemeral port before LRU pruning removes oldest base DB
      const started = await startStatelessMcpHttpServer({
        resolveContext: () => ({ worktreeRoot: dir, baseDbPath }),
      });
      try {
        const health = await fetch(`http://127.0.0.1:${started.port}/health`);
        assert.equal(health.status, 200);

        const rpcRes = await fetch(started.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "kolid_check", arguments: {} } }),
        });
        assert.equal(rpcRes.status, 200);
        const body = (await rpcRes.json()) as { result: { structuredContent: { cycleCount: number } } };
        assert.equal(body.result.structuredContent.cycleCount, 1);
      } finally {
        started.server.close();
      }

      // Verify LRU prunes 5 base files down to 3
      for (const id of ["222222222222", "333333333333", "444444444444", "555555555555"]) {
        await writeFile(join(dir, "cache", "bases", `base-${id}.db`), "stub", "utf8");
      }
      const prune = await pruneBaseSnapshotsLru(join(dir, "cache"), 3);
      assert.equal(prune.keptBases.length, 3);
      assert.equal(prune.removedBases.length, 2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
