import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBaseStore } from "../packages/store/dist/index.js";
import { LazyDomainRegistry } from "../packages/ingest/dist/index.js";
import { TsDomainProvider } from "../packs/ts/dist/index.js";
import { RustDomainProvider } from "../packs/rust/dist/index.js";
import { KOLID_MCP_TOOLS, invokeKolidMcpTool } from "../packages/mcp/dist/index.js";

describe("5-Tool Stateless MCP Surface (Ticket #6)", () => {
  it("exposes exactly 5 read-only tools and preserves provenance + rejects path traversal", async () => {
    assert.equal(KOLID_MCP_TOOLS.length, 5);
    assert.ok(KOLID_MCP_TOOLS.every((t) => t.readOnlyHint === true));

    const dir = await mkdtemp(join(tmpdir(), "kolid-mcp-"));
    try {
      await mkdir(join(dir, "src"), { recursive: true });
      await writeFile(
        join(dir, "src/lib.rs"),
        'pub fn fetch_users() { let _ = sqlx::query!("SELECT id FROM users"); }\n',
        "utf8",
      );
      await writeFile(
        join(dir, "src/app.ts"),
        "export function startApp() { return 1; }\n",
        "utf8",
      );

      const registry = new LazyDomainRegistry();
      registry.registerEager(new TsDomainProvider());
      registry.registerEager(new RustDomainProvider());

      const baseDbPath = join(dir, ".kolid", "base.db");
      await buildBaseStore({
        repoRoot: dir,
        baseDbPath,
        extractFile: (ctx) => registry.extractFile(ctx),
      });

      const ctx = { worktreeRoot: dir, baseDbPath };

      // 1. kolid_explore
      const exp = invokeKolidMcpTool(ctx, "kolid_explore", { query: "startApp" });
      assert.match(exp.text, /ast_syntax/);

      // 2. kolid_impact (honest UNKNOWN when no callers)
      const impUnknown = invokeKolidMcpTool(ctx, "kolid_impact", { target: "startApp" });
      assert.equal(impUnknown.structuredContent["risk"], "UNKNOWN");

      // 3. kolid_impact (cross-boundary Rust -> SQL)
      const impSql = invokeKolidMcpTool(ctx, "kolid_impact", { target: "sql://table/users" });
      assert.match(impSql.text, /cross_boundary_exact/);

      // 4. kolid_check & kolid_status
      const chk = invokeKolidMcpTool(ctx, "kolid_check");
      assert.equal(chk.structuredContent["cycleCount"], 0);

      const st = invokeKolidMcpTool(ctx, "kolid_status");
      assert.equal(st.structuredContent["baseFileCount"], 2);

      // 5. Reject path traversal
      assert.throws(() => {
        invokeKolidMcpTool(ctx, "kolid_explore", { filePath: "../../etc/passwd" });
      }, /Path traversal rejected/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
