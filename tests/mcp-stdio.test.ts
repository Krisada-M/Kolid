import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildBaseStore } from "../packages/store/dist/index.js";
import { LazyDomainRegistry } from "../packages/ingest/dist/index.js";
import { TsDomainProvider } from "../packs/ts/dist/index.js";
import { handleMcpJsonRpcRequest } from "../packages/mcp/dist/index.js";

const CLI_BIN = resolve("packages/cli/dist/bin.js");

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

  it("handles initialize, tools/list, and tools/call over real `kolid mcp` stdio subprocess", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kolid-mcp-e2e-"));
    try {
      await mkdir(join(dir, "src"), { recursive: true });
      await writeFile(
        join(dir, "src/index.ts"),
        "export function bootServer() { return true; }\n",
        "utf8",
      );
      execFileSync("git", ["init", "-q"], { cwd: dir });
      execFileSync("git", ["add", "."], { cwd: dir });
      execFileSync(
        "git",
        ["-c", "user.name=test", "-c", "user.email=test@local", "commit", "-qm", "init"],
        { cwd: dir },
      );

      const idx = spawnSync(process.execPath, [CLI_BIN, "index"], {
        cwd: dir,
        encoding: "utf8",
        timeout: 10000,
      });
      assert.equal(idx.status, 0, `kolid index failed: ${idx.stderr}`);

      const payload = [
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "test", version: "0.1.0" },
          },
        }),
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
        JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "kolid_status", arguments: {} },
        }),
      ].join("\n") + "\n";

      const proc = spawnSync(process.execPath, [CLI_BIN, "mcp"], {
        cwd: dir,
        input: payload,
        encoding: "utf8",
        timeout: 10000,
      });

      assert.equal(proc.status, 0, `kolid mcp failed: ${proc.stderr}`);
      const lines = proc.stdout.trim().split("\n").filter((l) => l.length > 0);
      assert.equal(lines.length, 3, `Expected 3 JSON-RPC responses, got: ${proc.stdout}`);

      const r1 = JSON.parse(lines[0]!) as { id: number; result?: { protocolVersion?: string } };
      const r2 = JSON.parse(lines[1]!) as {
        id: number;
        result?: { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> };
      };
      const r3 = JSON.parse(lines[2]!) as {
        id: number;
        result?: { isError?: boolean; structuredContent?: { baseFileCount?: number } };
      };

      assert.equal(r1.id, 1);
      assert.equal(r1.result?.protocolVersion, "2024-11-05");
      assert.equal(r2.id, 2);
      assert.equal(r2.result?.tools.length, 5);
      assert.ok(r2.result?.tools.every((t) => t.annotations?.readOnlyHint === true));
      assert.equal(r3.id, 3);
      assert.equal(r3.result?.isError, false);
      assert.equal(r3.result?.structuredContent?.baseFileCount, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
