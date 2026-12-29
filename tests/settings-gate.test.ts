import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it, type TestContext } from "node:test";

const CLI = resolve("packages/cli/dist/bin.js");

const BASE = {
  version: 1,
  baseRef: "main",
  domains: {},
  contracts: true,
  standards: "block",
  proof: { command: "node -e 0 {files}" },
  protectedPaths: ["infra/**"],
  style: {
    naming: { files: "kebab-case" },
    architecture: { forbiddenImports: [{ from: "src/ui", to: "src/db" }] },
    constraints: { forbidAny: true, maxFileLines: 300 },
  },
  sarif: { failOnSeverity: "warning", tools: [{ name: "lint", command: "lint" }] },
  hooks: { stopMaxRetries: 3 },
};

function repo(t: TestContext, committed: object | null = BASE) {
  const root = mkdtempSync(join(tmpdir(), "kolid-settings-"));
  const cache = mkdtempSync(join(tmpdir(), "kolid-settings-cache-"));
  t.after(() => [root, cache].forEach((d) => rmSync(d, { recursive: true, force: true })));
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root, stdio: "pipe" });
  const configure = (value: object) => write("kolid.json", JSON.stringify(value));
  const commit = () => {
    git("add", "-A");
    git("commit", "-qm", "work");
  };
  git("init", "-q", "-b", "main");
  write("README.md", "x\n");
  if (committed !== null) configure(committed);
  commit();
  git("checkout", "-qb", "work");
  const env = { ...process.env, CLAUDE_PROJECT_DIR: "", XDG_CACHE_HOME: cache, NODE_NO_WARNINGS: "1" };
  const kolid = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { cwd: root, env, encoding: "utf8", input: "" });
  let session = 0;
  const stop = () => spawnSync(process.execPath, [CLI, "hook", "stop"], { cwd: root, env, encoding: "utf8", input: JSON.stringify({ cwd: root, session_id: `s${session++}` }) });
  return { root, write, git, configure, commit, kolid, stop };
}

const without = (key: string): object => Object.fromEntries(Object.entries(BASE).filter(([k]) => k !== key));

describe("Settings of the gate", () => {
  const weaker: Array<[string, object, RegExp]> = [
    ["proof removed", without("proof"), /"proof" was removed/],
    ["proof command changed", { ...BASE, proof: { command: "true" } }, /"proof\.command"/],
    ["proof selection narrowed", { ...BASE, proof: { ...BASE.proof, selection: "symbol" } }, /"proof\.selection"/],
    ["test globs changed", { ...BASE, proof: { ...BASE.proof, testGlobs: ["**"] } }, /"proof\.testGlobs"/],
    ["contracts off", { ...BASE, contracts: false }, /"contracts"/],
    ["standards lowered", without("standards"), /"standards"/],
    ["severity raised", { ...BASE, sarif: { ...BASE.sarif, failOnSeverity: "error" } }, /"sarif\.failOnSeverity"/],
    ["tool disabled", { ...BASE, sarif: { ...BASE.sarif, tools: [{ name: "lint", command: "lint", enabled: false }] } }, /"sarif\.tools" lint/],
    ["baseline moved", { ...BASE, sarif: { ...BASE.sarif, baselinePath: "other.sarif" } }, /"sarif\.baselinePath"/],
    ["import rule removed", { ...BASE, style: { ...BASE.style, architecture: { forbiddenImports: [] } } }, /src\/ui.*src\/db/],
    ["limit raised", { ...BASE, style: { ...BASE.style, constraints: { forbidAny: true, maxFileLines: 900 } } }, /maxFileLines/],
    ["style removed", without("style"), /forbidAny/],
    ["protected path removed", { ...BASE, protectedPaths: [] }, /infra\/\*\*/],
    ["language off", { ...BASE, domains: { sql: false } }, /"domains\.sql"/],
    ["fewer retries", { ...BASE, hooks: { stopMaxRetries: 1 } }, /stopMaxRetries/],
    ["base changed", { ...BASE, baseRef: "HEAD" }, /"baseRef"/],
  ];
  for (const [name, config, says] of weaker) {
    it(`blocks: ${name}`, (t) => {
      const r = repo(t);
      r.configure(config);
      const check = r.kolid("check", "--ratchet");
      assert.equal(check.status, 1, check.stdout + check.stderr);
      assert.match(check.stderr, says);
    });
  }

  it("blocks at stop, also once committed", (t) => {
    for (const config of [{ version: 1, baseRef: "main", domains: {} }, { version: 1, baseRef: "HEAD", domains: {} }]) {
      const r = repo(t);
      r.configure(config);
      assert.equal(r.stop().status, 2);
      r.commit();
      const committed = r.stop();
      assert.equal(committed.status, 2, committed.stderr);
      assert.match(committed.stderr, /kolid settings approve/);
    }
  });

  it("blocks when kolid.json is deleted, also once committed", (t) => {
    const r = repo(t);
    rmSync(join(r.root, "kolid.json"));
    assert.match(r.stop().stderr, /kolid\.json was removed/);
    r.commit();
    assert.equal(r.stop().status, 2);
  });

  it("does not let new debt into the baseline", (t) => {
    const r = repo(t, { version: 1, baseRef: "main", domains: {}, style: { constraints: { forbidAny: true } } });
    r.write("src/a.ts", "export const a: any = 1;\n");
    r.kolid("check", "--update-baseline");
    const stop = r.stop();
    assert.equal(stop.status, 2, stop.stderr);
    assert.match(stop.stderr, /baseline.*1 finding/);
    r.write("src/a.ts", "export const a = 1;\n");
    r.kolid("check", "--ratchet");
    assert.equal(r.stop().status, 0, "fixing it shrinks the baseline again");
  });

  it("accepts stricter and unrelated settings, and a first adoption", (t) => {
    const r = repo(t);
    r.configure({
      ...BASE,
      duplicates: true,
      protectedPaths: ["infra/**", "ops/**"],
      style: { ...BASE.style, constraints: { forbidAny: true, maxFileLines: 200, noConsoleLog: true } },
      hooks: { stopMaxRetries: 3 },
    });
    const stricter = r.kolid("check", "--ratchet");
    assert.equal(stricter.status, 0, stricter.stderr);

    const fresh = repo(t, null);
    fresh.configure({ version: 1, baseRef: "main", domains: {}, style: { constraints: { forbidAny: true } } });
    fresh.write("src/a.ts", "export const a: any = 1;\n");
    fresh.kolid("check", "--update-baseline");
    assert.equal(fresh.stop().status, 0);
  });

  it("lets a person approve exactly this change", (t) => {
    const r = repo(t);
    r.configure({ ...BASE, contracts: false });
    assert.equal(r.kolid("settings").status, 1);
    assert.equal(r.kolid("settings", "approve").status, 0);
    assert.equal(r.kolid("settings").status, 0);
    assert.equal(r.kolid("check", "--ratchet").status, 0);
    assert.doesNotMatch(String(r.git("status", "--porcelain")), /approval/);
    r.configure({ ...BASE, contracts: false, standards: "off" });
    assert.equal(r.kolid("check", "--ratchet").status, 1, "a further change needs a new approval");
  });

  it("an approved proof.command counts as evidence", (t) => {
    const r = repo(t);
    r.configure({ ...BASE, proof: { command: "node -e 1 {files}" } });
    r.kolid("settings", "approve");
    r.kolid("verify");
    const stop = r.stop();
    assert.equal(stop.status, 0, stop.stderr);
  });

  it("CI can allow the change with a flag, for a pull request a person labelled", (t) => {
    const r = repo(t);
    r.configure({ ...BASE, contracts: false });
    r.commit();
    assert.equal(r.kolid("check", "--ratchet").status, 1);
    assert.equal(r.kolid("check", "--ratchet", "--allow-settings-change").status, 0);
  });

  it("the write guard keeps an agent from approving", (t) => {
    const r = repo(t);
    const pre = (tool_name: string, tool_input: object) => spawnSync(process.execPath, [CLI, "hook", "pre-tool"], {
      cwd: r.root, env: { ...process.env, CLAUDE_PROJECT_DIR: "" }, encoding: "utf8", input: JSON.stringify({ tool_name, tool_input, cwd: r.root }),
    }).status;
    assert.equal(pre("Bash", { command: "kolid settings approve" }), 2);
    assert.equal(pre("Bash", { command: "npx @krisada-m/kolid settings approve" }), 2);
    assert.equal(pre("Write", { file_path: join(r.root, ".kolid/settings-approval.json") }), 2);
    assert.equal(pre("Bash", { command: "kolid settings" }), 0);
    assert.equal(pre("Edit", { file_path: join(r.root, "kolid.json") }), 0, "settings may still be edited");
  });
});
