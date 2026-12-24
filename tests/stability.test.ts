import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { describe, it, type TestContext } from "node:test";

const CLI = resolve("packages/cli/dist/bin.js");

function repo(t: TestContext, files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "kolid stable ก-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "base");
  const env = { ...process.env, CLAUDE_PROJECT_DIR: "", XDG_CACHE_HOME: join(root, ".git/cache"), NODE_NO_WARNINGS: "1", KOLID_ALLOW_PLUGINS: "1" };
  const kolid = (args: string[], input = "") => spawnSync(process.execPath, [CLI, ...args], { cwd: root, env, encoding: "utf8", input, timeout: 30_000 });
  const stores = () => join(root, ".git/kolid");
  const databases = () => (readdirSync(stores(), { recursive: true }) as string[]).filter((f) => f.endsWith(".db")).map((f) => join(stores(), f));
  return { root, env, git, kolid, stores, databases };
}

const files = {
  "kolid.json": JSON.stringify({ version: 1, baseRef: "main", domains: {}, duplicates: true }),
  "src/a.ts": 'import { b } from "./b";\nexport const a = () => b();\n',
  "src/b.ts": "export const b = () => 1;\n",
};

describe("MCP server", () => {
  function server(t: TestContext, r: ReturnType<typeof repo>) {
    const child = spawn(process.execPath, [CLI, "mcp"], { cwd: r.root, env: r.env });
    t.after(() => child.kill());
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const raw = async (text: string) => {
      child.stdin.write(`${text}\n`);
      const line = (await lines.next()).value as string | undefined;
      assert.ok(line !== undefined, "the server is gone");
      return JSON.parse(line);
    };
    const impact = async (target: string) => (await raw(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "kolid_impact", arguments: { target } } }))).result.content[0].text as string;
    return { raw, impact };
  }

  it("starts without an index and builds one when it is first asked", async (t) => {
    const { raw, impact } = server(t, repo(t, files));
    const hello = await raw('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}');
    assert.equal(hello.result.protocolVersion, "2025-03-26");
    assert.match(hello.result.serverInfo.version, /^\d+\.\d+\.\d+/);
    assert.match(await impact("b"), /src\/a\.ts#a/);
  });

  it("survives messages it cannot read", async (t) => {
    const { raw, impact } = server(t, repo(t, files));
    for (const bad of ["null", "5", "{}", '{"jsonrpc":"2.0","id":1,"method":7}']) assert.equal((await raw(bad)).error.code, -32600, bad);
    assert.equal((await raw("{oops")).error.code, -32700);
    assert.equal((await raw('[{"jsonrpc":"2.0","id":4,"method":"ping"},{"jsonrpc":"2.0","method":"x"}]')).length, 1);
    assert.deepEqual((await raw('{"jsonrpc":"2.0","id":9,"method":"ping","params":null}')).result, {});
    assert.match(await impact(""), /"target" must name a symbol/);
  });

  it("builds the index again when it is deleted or cut short while running", async (t) => {
    const r = repo(t, files);
    const { impact } = server(t, r);
    assert.match(await impact("b"), /src\/a\.ts#a/);
    rmSync(r.stores(), { recursive: true });
    assert.match(await impact("b"), /src\/a\.ts#a/);
    for (const db of r.databases()) truncateSync(db, 5000);
    assert.match(await impact("b"), /src\/a\.ts#a/);
  });
});

describe("Damaged index", () => {
  it("is replaced by every command, the Stop hook included", (t) => {
    const r = repo(t, files);
    for (const args of [["index"], ["diff"], ["check"], ["affected"], ["hook", "stop"]]) {
      r.kolid(["index"]);
      for (const db of r.databases()) writeFileSync(db, "not a database ".repeat(500));
      const out = r.kolid(args, args[0] === "hook" ? "{}" : "");
      assert.equal(out.status, 0, `${args.join(" ")}: ${out.stderr}`);
      assert.match(r.kolid(["impact", "b"]).stdout, /src\/a\.ts#a/);
    }
  });

  it("explains a failure in one line", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "kolid-nogit-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const out = spawnSync(process.execPath, [CLI, "affected"], { cwd: dir, encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1" } });
    assert.equal(out.status, 1);
    assert.match(out.stderr, /^kolid affected: .* is not a Git repository[^\n]*\n$/);
  });
});

describe("Plugins that misbehave", () => {
  const withPlugin = (t: TestContext, type: string, source: string) =>
    repo(t, { ...files, "x.zz": "x\n", "p.mjs": source, "kolid.json": JSON.stringify({ version: 1, baseRef: "main", domains: {}, plugins: [{ id: "p", type, module: "p.mjs", timeoutSeconds: 1 }] }) });

  for (const [what, source, reason] of [
    ["exits early", "export default () => process.exit(0);", /stopped \(exit 0\) without an answer/],
    ["never ends", "export default () => { for (;;); };", /did not finish in 1 s/],
    ["never answers", "export default () => new Promise(() => setInterval(() => {}, 1e3));", /did not finish in 1 s/],
    ["throws", 'export default () => { throw new Error("boom"); };', /failed: boom/],
    ["throws later", 'export default () => { setTimeout(() => { throw new Error("late"); }, 5); return new Promise(() => setInterval(() => {}, 1e3)); };', /stopped \(exit 1\)/],
  ] as const) {
    it(`a checker that ${what} blocks with a reason and never passes`, (t) => {
      const r = withPlugin(t, "checker", source);
      const check = r.kolid(["check"]);
      assert.equal(check.status, 1);
      assert.match(check.stderr, reason);
      const stop = r.kolid(["hook", "stop"], "{}");
      assert.equal(stop.status, 2);
      assert.match(stop.stderr, reason);
    });
  }

  it("keeps what a checker prints out of stdout", (t) => {
    const r = withPlugin(t, "checker", 'export default () => { console.log("noise"); return { version: "2.1.0", runs: [] }; };');
    assert.equal(r.kolid(["hook", "stop", "--format", "cursor"], "{}").stdout, "{}\n");
  });

  for (const [what, body, reason] of [
    ["throws", '() => { throw new Error("bad file"); }', /plugin "p": bad file/],
    ["returns the wrong shape", "() => ({ nodes: 5 })", /"nodes" must be an array/],
    ["returns a broken row", '() => ({ nodes: [{ symbolUri: null }], edges: [], unresolvedRefs: [] })', /nodes\[0\] has a missing/],
    ["never answers", "() => new Promise(() => {})", /no answer in 1 s/],
  ] as const) {
    it(`a domain plugin that ${what} costs only its own file`, (t) => {
      const r = withPlugin(t, "domain", `export default { id: "p", extensions: [".zz"], canHandle: (p) => p.endsWith(".zz"), extract: ${body} };`);
      const index = r.kolid(["index", "--allow-plugins"]);
      assert.equal(index.status, 0, index.stderr);
      assert.match(index.stdout, /failed=1/);
      assert.match(index.stderr, reason);
      assert.match(r.kolid(["impact", "b", "--allow-plugins"]).stdout, /src\/a\.ts#a/);
    });
  }
});

describe("kolid doctor", () => {
  it("finds what would stop an agent, with the fix", (t) => {
    const r = repo(t, files);
    const bare = r.kolid(["doctor"]);
    assert.match(bare.stdout, /no agent in this repository uses Kolid yet\n\s+fix: kolid setup claude/);
    assert.match(bare.stdout, /ok\s+the MCP server answers/);
    assert.match(bare.stdout, /ok\s+the index is current/);
    writeFileSync(join(r.root, "kolid.json"), "{ nope");
    const broken = r.kolid(["doctor"]);
    assert.equal(broken.status, 1);
    assert.match(broken.stdout, /fail\s+.*kolid\.json/);
  });
});
