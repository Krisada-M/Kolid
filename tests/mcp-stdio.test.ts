import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBaseStore } from "../packages/store/dist/index.js";
import { LazyDomainRegistry } from "../packages/ingest/dist/index.js";
import { TsDomainProvider } from "../packs/ts/dist/index.js";
import { handleMcpJsonRpcRequest } from "../packages/mcp/dist/index.js";

describe("MCP JSON-RPC 2.0 Stdio Handler", () => {
  it("handles initialize, tools/list, and tools/call cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kolid-mcp-rpc-"));
    try {
      await mkdir(join(dir, "src"), { recursive: true });
      await writeFile(
        join(dir, "src/index.ts"),
        "export function bootServer() { return true; }\n",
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

      const ctx = { worktreeRoot: dir, baseDbPath };

      const initResp = handleMcpJsonRpcRequest(ctx, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
      });
      assert.equal(initResp?.id, 1);
      assert.ok(initResp?.result);

      const listResp = handleMcpJsonRpcRequest(ctx, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
      });
      const tools = (listResp?.result as { tools: Array<{ name: string }> }).tools;
      assert.equal(tools.length, 5);

      const callResp = handleMcpJsonRpcRequest(ctx, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "kolid_explore", arguments: { query: "bootServer" } },
      });
      const callResult = callResp?.result as { content: Array<{ text: string }>; isError: boolean };
      assert.equal(callResult.isError, false);
      assert.match(callResult.content[0]?.text ?? "", /bootServer/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
