import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildBaseStore } from "../packages/store/dist/index.js";
import { LazyDomainRegistry } from "../packages/ingest/dist/index.js";
import { TsDomainProvider } from "../packs/ts/dist/index.js";
import { handleMcpJsonRpcRequest, startStatelessMcpHttpServer } from "../packages/mcp/dist/index.js";
import { request } from "node:http";

const CLI_BIN = resolve("packages/cli/dist/bin.js");

describe("MCP HTTP request origin", () => {
  it("serves only local Host and Origin headers", async (t) => {
    const { server, port } = await startStatelessMcpHttpServer({
      resolveContext: () => ({ worktreeRoot: "", baseDbPath: "" }),
    });
    t.after(() => server.close());
    /** `fetch` refuses to set Host, so speak HTTP directly. */
    const status = (headers: Record<string, string>, method = "POST", path = "/mcp") =>
      new Promise<number>((done, fail) => {
        const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
          res.resume();
          done(res.statusCode ?? 0);
        });
        req.on("error", fail);
        req.end(method === "POST" ? JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) : undefined);
      });

    for (const headers of [
      {},
      { host: `localhost:${port}` },
      { host: `[::1]:${port}` },
      { origin: "http://localhost:3000" },
      { origin: "http://127.0.0.1" },
    ]) {
      assert.equal(await status(headers), 200, JSON.stringify(headers));
    }
    for (const headers of [
      { host: `evil.example:${port}` },
      { host: `127.0.0.1.evil.example:${port}` },
      { origin: "http://evil.example" },
      { origin: "http://localhost.evil.example" },
      { origin: "null" },
    ]) {
      assert.equal(await status(headers), 403, JSON.stringify(headers));
    }
    assert.equal(await status({ host: "evil.example" }, "GET", "/health"), 403);
  });
});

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

  for (const transport of ["stdio", "http"] as const) {
    it(`reconciles before each tool call and follows a re-indexed base (${transport})`, async (t) => {
      const dir = await mkdtemp(join(tmpdir(), "kolid-mcp-fresh-"));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const git = (...args: string[]) =>
        execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@local", ...args], { cwd: dir });
      const index = () => {
        const res = spawnSync(process.execPath, [CLI_BIN, "index"], { cwd: dir, encoding: "utf8", timeout: 10000 });
        assert.equal(res.status, 0, `kolid index failed: ${res.stderr}`);
      };
      await mkdir(join(dir, "src"), { recursive: true });
      await writeFile(join(dir, ".gitignore"), ".kolid/\n", "utf8");
      await writeFile(join(dir, "src/index.ts"), "export function bootServer() {}\n", "utf8");
      git("init", "-q");
      git("add", ".");
      git("commit", "-qm", "init");
      index();

      const args = transport === "http" ? ["mcp", "--http"] : ["mcp"];
      const child = spawn(process.execPath, [CLI_BIN, ...args], { cwd: dir });
      t.after(() => child.kill());
      const readLine = (stream: NodeJS.ReadableStream) => {
        const lines = createInterface({ input: stream })[Symbol.asyncIterator]();
        return async () => (await lines.next()).value as string;
      };
      let send: (body: string) => Promise<string>;
      if (transport === "http") {
        const next = readLine(child.stderr);
        // Node 22 warns about `node:sqlite` on stderr before the banner.
        let url: string | undefined;
        while (url === undefined) {
          const line = await next();
          assert.ok(line !== undefined, "server exited before listening");
          url = /listening on (\S+)/.exec(line)?.[1];
        }
        const endpoint = url;
        send = async (body) => (await fetch(endpoint, { method: "POST", body })).text();
      } else {
        const next = readLine(child.stdout);
        send = (body) => {
          child.stdin.write(`${body}\n`);
          return next();
        };
      }
      let id = 0;
      const call = async (name: string, callArgs: Record<string, unknown>) => {
        const body = JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: callArgs } });
        const parsed = JSON.parse(await send(body)) as {
          result: { content: Array<{ text: string }>; structuredContent: Record<string, unknown> };
        };
        return parsed.result;
      };

      await call("kolid_status", {});
      await writeFile(join(dir, "src/late.ts"), "export function addedAfterStartup() {}\n", "utf8");
      const found = await call("kolid_explore", { query: "addedAfterStartup" });
      assert.match(found.content[0]?.text ?? "", /src\/late\.ts/);

      // A path alias added while the server runs must apply to files parsed afterwards.
      await writeFile(join(dir, "tsconfig.json"), '{"compilerOptions":{"paths":{"@/*":["src/*"]}}}', "utf8");
      await writeFile(
        join(dir, "src/user.ts"),
        'import { addedAfterStartup } from "@/late";\nexport function user() { addedAfterStartup(); }\n',
        "utf8",
      );
      const impact = await call("kolid_impact", { target: "ts://src/late.ts#addedAfterStartup" });
      assert.match(impact.content[0]?.text ?? "", /ts:\/\/src\/user\.ts#user/);

      git("add", ".");
      git("commit", "-qm", "late");
      index();
      const status = await call("kolid_status", {});
      assert.equal(status.structuredContent["baseFileCount"], 4);
      assert.equal(status.structuredContent["deltaFileCount"], 0);
    });
  }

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
