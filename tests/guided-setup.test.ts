import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { describe, it, type TestContext } from "node:test";

const CLI = resolve("packages/cli/dist/bin.js");

const project = {
  "package.json": JSON.stringify({ type: "module", scripts: { test: "node --test" } }),
  "src/price.js": "export const price = () => 1;\n",
  "test/price.test.js": 'import test from "node:test";\nimport { price } from "../src/price.js";\ntest("price", () => { if (price() !== 1) throw new Error("wrong"); });\n',
};

/** A cloned repository whose default branch is `branch`, on a machine that has `kolid` and an empty home. */
function clone(t: TestContext, files: Record<string, string>, branch = "main") {
  const top = mkdtempSync(join(tmpdir(), "kolid-guided-"));
  t.after(() => rmSync(top, { recursive: true, force: true }));
  const [root, home, bin] = ["repo", "home", "bin"].map((d) => join(top, d)) as [string, string, string];
  const put = (base: string) => (path: string, text: string) => {
    mkdirSync(dirname(join(base, path)), { recursive: true });
    writeFileSync(join(base, path), text);
  };
  const write = put(root);
  mkdirSync(home);
  put(bin)("kolid", `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`);
  chmodSync(join(bin, "kolid"), 0o755);
  for (const [path, text] of Object.entries(files)) write(path, text);

  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root, encoding: "utf8", stdio: "pipe" });
  git("init", "-q", "-b", branch);
  // A person's own ignore file may hide what the tests look for.
  git("config", "core.excludesFile", join(top, "none"));
  git("add", "-A");
  git("commit", "-qm", "base");
  execFileSync("git", ["init", "-q", "--bare", join(top, "origin.git")]);
  git("remote", "add", "origin", join(top, "origin.git"));
  git("push", "-q", "origin", branch);
  git("remote", "set-head", "origin", branch);

  // Under this variable a nested test runner reports success without running anything.
  const { NODE_TEST_CONTEXT: _, ...inherited } = process.env;
  const env = { ...inherited, HOME: home, PATH: `${bin}${delimiter}${process.env["PATH"] ?? ""}`, CLAUDE_PROJECT_DIR: "", XDG_CACHE_HOME: join(top, "cache"), NODE_NO_WARNINGS: "1" };
  const kolid = (args: string[], input = "", cwd = root) => spawnSync(process.execPath, [CLI, ...args], { cwd, env, encoding: "utf8", input, timeout: 60_000 });
  return {
    root, git, write, kolid,
    inHome: put(home),
    has: (path: string) => existsSync(join(root, path)),
    read: (path: string) => readFileSync(join(root, path), "utf8"),
    config: () => JSON.parse(readFileSync(join(root, "kolid.json"), "utf8")) as { baseRef: string; proof?: { command: string } },
    changed: () => git("status", "--short", "-uall"),
  };
}

describe("kolid setup without a name", () => {
  it("leaves a gate that blocks committed work which no test has passed", (t) => {
    const r = clone(t, { ...project, "CLAUDE.md": "x\n" }, "master");
    const out = r.kolid(["setup"]);
    assert.equal(out.status, 0, out.stdout + out.stderr);
    assert.equal(r.config().baseRef, "origin/master");
    assert.equal(r.config().proof?.command, "node --test {files}");
    assert.ok(r.has(".mcp.json"));
    assert.ok(!r.has(".codex") && !r.has(".cursor"));

    r.git("add", "-A");
    r.git("commit", "-qm", "add kolid");
    r.git("push", "-q", "origin", "master");
    r.git("checkout", "-qb", "work");
    r.write("src/price.js", "export const price = () => 2;\n");
    r.git("commit", "-qam", "break it");
    const stop = r.kolid(["hook", "stop"], JSON.stringify({ cwd: r.root, session_id: "s" }));
    assert.equal(stop.status, 2, stop.stdout + stop.stderr);
    assert.equal(r.kolid(["verify"]).status, 1);
  });

  it("works from a folder inside the repository", (t) => {
    const r = clone(t, { ...project, "CLAUDE.md": "x\n" });
    assert.equal(r.kolid(["setup"], "", join(r.root, "src")).status, 0);
    assert.ok(r.has("kolid.json") && r.has(".mcp.json"));
    assert.ok(!r.has("src/kolid.json"));
  });

  it("leaves proof out when the tests do not run here, and says how to add it", (t) => {
    const r = clone(t, { ...project, "test/price.test.js": "throw new Error('needs a database');\n" });
    const out = r.kolid(["setup"]);
    assert.equal(r.config().proof, undefined);
    assert.match(out.stdout, /proof of done is off: .*node --test test\/price\.test\.js/);
    assert.match(out.stdout, /"proof": \{ "command": /);
  });

  it("changes nothing the second time, and never an existing kolid.json or server entry", (t) => {
    const mine = '{"version":1,"baseRef":"origin/main","domains":{}}';
    const server = `${JSON.stringify({ mcpServers: { kolid: { type: "http", url: "http://127.0.0.1:3847/mcp" } } }, null, 2)}\n`;
    const r = clone(t, { ...project, "kolid.json": mine, ".mcp.json": server, ".claude/settings.json": JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "mine" }] }] } }) });
    assert.equal(r.kolid(["setup"]).status, 0);
    assert.equal(r.read("kolid.json"), mine);
    assert.equal(r.read(".mcp.json"), server);
    assert.match(r.read(".claude/settings.json"), /"mine"[\s\S]*"kolid hook stop"/);
    r.git("add", "-A");
    assert.equal(r.kolid(["setup"]).status, 0);
    assert.equal(r.git("diff", "--name-only"), "");
  });

  it("asks the person's home when the repository names no agent", (t) => {
    const r = clone(t, project);
    r.inHome(".codex/config.toml", "");
    assert.equal(r.kolid(["setup"]).status, 0);
    assert.ok(r.has(".codex/hooks.json"));
    assert.ok(!r.has(".mcp.json"));

    const none = clone(t, project);
    const out = none.kolid(["setup"]);
    assert.ok(none.has("kolid.json"));
    assert.match(out.stdout, /no agent in this repository uses Kolid yet\n\s+fix: kolid setup claude/);
  });

  it("writes nothing on --dry-run, outside Git, or next to a config it cannot merge", (t) => {
    const r = clone(t, { ...project, "CLAUDE.md": "x\n" });
    const dry = r.kolid(["setup", "--dry-run"]);
    assert.equal(dry.status, 0);
    assert.match(dry.stdout, /origin\/main[\s\S]*node --test \{files\}/);
    assert.equal(r.changed(), "");

    r.write(".mcp.json", "{ nope");
    const refused = r.kolid(["setup"]);
    assert.equal(refused.status, 1);
    assert.doesNotMatch(refused.stdout, /Trying the tests/);
    assert.equal(r.changed(), "?? .mcp.json\n");

    const outside = mkdtempSync(join(tmpdir(), "kolid-no-git-"));
    t.after(() => rmSync(outside, { recursive: true, force: true }));
    const out = r.kolid(["setup"], "", outside);
    assert.equal(out.status, 1);
    assert.match(out.stderr, /not a Git repository/);
    assert.ok(!existsSync(join(outside, "kolid.json")));
  });

  const pkg = (extra: object) => JSON.stringify(extra);
  const cases: Array<[string, Record<string, string>, RegExp]> = [
    ["vitest with pnpm", { "package.json": pkg({ devDependencies: { vitest: "3" }, scripts: { test: "vitest run --coverage" } }), "pnpm-lock.yaml": "", "a.test.ts": "" }, /pnpm vitest run \{files\}/],
    ["options it would lose", { "package.json": pkg({ scripts: { test: "node --test --import tsx" } }), "a.test.ts": "" }, /proof of done is off: .*JavaScript/],
    ["variables it would lose", { "package.json": pkg({ devDependencies: { jest: "30" }, scripts: { test: "NODE_OPTIONS=--experimental-vm-modules jest" } }), "a.test.js": "" }, /proof of done is off: .*JavaScript/],
    ["jest with npm", { "package.json": pkg({ devDependencies: { jest: "30" } }), "a.spec.js": "" }, /npx jest \{files\}/],
    ["bun", { "package.json": pkg({ scripts: { test: "bun test" } }), "a.test.ts": "" }, /bun test \{files\}/],
    ["Go", { "go.mod": "module x\n", "a_test.go": "" }, /go test \{dirs\}/],
    ["pytest with uv", { "uv.lock": "", "tests/test_a.py": "" }, /uv run pytest \{files\}/],
    ["two languages", { "go.mod": "module x\n", "a_test.go": "", "tests/test_a.py": "" }, /proof of done is off: .*Go and Python/],
    ["no tests", { "a.ts": "" }, /proof of done is off: .*no test files/],
  ];
  for (const [name, files, expected] of cases) {
    it(`recognizes the test command: ${name}`, (t) => {
      assert.match(clone(t, files).kolid(["setup", "--dry-run"]).stdout, expected);
    });
  }
});

it("kolid init compares with the default branch of the repository", (t) => {
  const r = clone(t, project, "master");
  assert.equal(r.kolid(["init"]).status, 0);
  assert.equal(r.config().baseRef, "origin/master");
});

it("kolid doctor fails in a shallow clone, for the same reason", (t) => {
  const r = clone(t, { ...project, "kolid.json": '{"version":1,"baseRef":"origin/main","domains":{}}' });
  assert.equal(r.kolid(["doctor"]).status, 0);
  r.write(".git/shallow", r.git("rev-parse", "HEAD"));
  const out = r.kolid(["doctor"]);
  assert.equal(out.status, 1);
  assert.match(out.stdout, /fail\s+.*shallow clone.*\n\s+fix: git fetch --unshallow/);
});

it("kolid doctor fails when baseRef does not exist, because committed work would pass unseen", (t) => {
  for (const config of ['{"version":1,"baseRef":"origin/main","domains":{}}', '{"version":1,"domains":{}}']) {
    const out = clone(t, { ...project, "kolid.json": config }, "master").kolid(["doctor"]);
    assert.equal(out.status, 1);
    assert.match(out.stdout, /fail\s+baseRef "origin\/main" does not exist.*\n\s+fix: .*"origin\/master"/);
  }
});
