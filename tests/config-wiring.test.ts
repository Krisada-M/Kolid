import { describe, it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI_BIN = resolve("packages/cli/dist/bin.js");

function repo(t: TestContext, config: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), "kolid-config-wiring-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@local", ...args], { cwd: dir, encoding: "utf8" }).trim();
  const write = (name: string, content: string) => writeFileSync(join(dir, name), content);
  const commit = () => {
    git("add", ".");
    git("commit", "-qm", "c");
    return git("rev-parse", "HEAD");
  };
  const kolid = (...args: string[]) =>
    spawnSync(process.execPath, [CLI_BIN, ...args], { cwd: dir, encoding: "utf8", timeout: 20000 });
  const coverage = () => {
    const index = kolid("index");
    assert.equal(index.status, 0, index.stderr);
    const status = kolid("status", "--coverage", "--json");
    assert.equal(status.status, 0, status.stderr);
    return JSON.parse(status.stdout) as {
      deltaFileCount: number;
      coverage: { byDomain: Record<string, number>; totalObjectMembers: number; zeroArtifactFiles: string[] };
    };
  };
  git("init", "-q", "-b", "main");
  write("kolid.json", JSON.stringify({ version: 1, domains: {}, ...config }));
  return { dir, git, write, commit, kolid, coverage };
}

describe("kolid.json settings take effect", () => {
  it("builds the base at the merge base with baseRef", (t) => {
    const { git, write, commit, coverage } = repo(t, { baseRef: "release" });
    write("a.ts", "export function a() {}\n");
    commit();
    git("branch", "release");
    write("b.ts", "export function b() {}\n");
    commit();
    assert.equal(coverage().deltaFileCount, 1);
  });

  it("skips disabled domains and files above the cache limits", (t) => {
    const { write, commit, coverage } = repo(t, {
      domains: { sql: false },
      cache: { maxFileBytes: 65536, maxJsonBytes: 4096 },
    });
    write("a.ts", "export function a() {}\n");
    write("big.ts", `export function big() {}\n//${"x".repeat(70_000)}\n`);
    write("big.json", JSON.stringify({ key: "x".repeat(5000) }));
    write("q.sql", "CREATE TABLE t (id int);\n");
    commit();
    const { coverage: summary } = coverage();
    assert.deepEqual(summary.byDomain, { json: 1, ts: 1 }, "kolid.json and a.ts only");
  });

  it("keeps at most cache.maxBaseSnapshots base stores", (t) => {
    const { dir, write, commit, coverage } = repo(t, { cache: { maxBaseSnapshots: 1 } });
    write("a.ts", "export function a() {}\n");
    commit();
    coverage();
    write("b.ts", "export function b() {}\n");
    commit();
    coverage();
    const bases = readdirSync(join(dir, ".git/kolid/bases")).filter((name) => name.endsWith(".db"));
    assert.equal(bases.length, 1, bases.join(", "));
  });

  it("exits 2 with one line when kolid.json is invalid", (t) => {
    const { write, commit, kolid } = repo(t, {});
    commit();
    write("kolid.json", "{ invalid");
    for (const command of ["index", "status", "diff"]) {
      const res = kolid(command);
      assert.equal(res.status, 2, `${command}: ${res.stderr}`);
      assert.match(res.stderr, new RegExp(`^kolid ${command}: .*kolid\\.json\\n$`));
    }
  });
});
