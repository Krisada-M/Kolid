import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it, type TestContext } from "node:test";

const CLI = resolve("packages/cli/dist/bin.js");
const config = (extra: object = {}): string => JSON.stringify({ version: 1, baseRef: "origin/main", domains: {}, contracts: true, proof: { command: "node --test {files}" }, ...extra });

/** A repository on `master`, whose kolid.json names a base that is not there. */
function repo(t: TestContext, kolidJson: string | null = config()) {
  const [root, cache] = [mkdtempSync(join(tmpdir(), "kolid-base-")), mkdtempSync(join(tmpdir(), "kolid-base-cache-"))];
  t.after(() => [root, cache].forEach((d) => rmSync(d, { recursive: true, force: true })));
  const write = (path: string, text: string): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root, encoding: "utf8", stdio: "pipe" });
  const commit = (message: string): void => {
    git("add", "-A");
    git("commit", "-qm", message);
  };
  if (kolidJson !== null) write("kolid.json", kolidJson);
  write("migrations/001_init.sql", "CREATE TABLE invoices (id int, amount int);\n");
  write("src/a.mjs", 'export const list = (db) => db.query("SELECT invoices.amount FROM invoices");\n');
  git("init", "-q", "-b", "master");
  const { NODE_TEST_CONTEXT: _, ...inherited } = process.env;
  const env = { ...inherited, CLAUDE_PROJECT_DIR: "", XDG_CACHE_HOME: cache, NODE_NO_WARNINGS: "1" };
  const kolid = (args: string[], input = "") => spawnSync(process.execPath, [CLI, ...args], { cwd: root, env, encoding: "utf8", input });
  const stop = () => kolid(["hook", "stop"], JSON.stringify({ cwd: root, session_id: "s" }));
  /** Drops a column that code still uses, in a commit of its own. */
  const breakIt = (): void => {
    commit("base");
    git("checkout", "-qb", "work");
    write("migrations/002_drop.sql", "ALTER TABLE invoices DROP COLUMN amount;\n");
    commit("drop");
  };
  return { git, write, commit, kolid, stop, breakIt };
}

const NO_BASE = /baseRef "origin\/main" does not exist here, so committed work is not checked/;

describe("a gate that has nothing to compare with", () => {
  it("does not pass, and says how to repair it", (t) => {
    const r = repo(t);
    r.breakIt();
    for (const args of [["check", "--ratchet"], ["check", "--ratchet", "--allow-settings-change"], ["verify"]]) {
      const out = r.kolid(args);
      assert.equal(out.status, 1, `${args.join(" ")}: ${out.stdout}${out.stderr}`);
      assert.match(out.stderr, NO_BASE);
      assert.match(out.stderr, /set "baseRef" in kolid\.json to "master"/);
    }
    const stop = r.stop();
    assert.equal(stop.status, 2);
    assert.match(stop.stderr, NO_BASE);
    r.git("branch", "-D", "master");
    assert.match(r.kolid(["check", "--ratchet"]).stderr, /Fix: fetch that branch, or set "baseRef"/);
  });

  it("works after the repair it asked for, without a person's approval", (t) => {
    const r = repo(t);
    r.breakIt();
    r.write("kolid.json", config({ baseRef: "master" }));
    r.commit("repair");
    const found = r.kolid(["check", "--ratchet"]);
    assert.equal(found.status, 1);
    assert.match(found.stderr, /contract-removed at src\/a\.mjs/);
    assert.doesNotMatch(found.stderr, /WEAKER GATE|does not exist/);
    r.write("src/a.mjs", 'export const list = (db) => db.query("SELECT invoices.id FROM invoices");\n');
    r.commit("fix");
    const clean = r.kolid(["check", "--ratchet"]);
    assert.equal(clean.status, 0, clean.stderr);
  });

  it("does not take another base, or a weaker setting next to the repair, for a repair", (t) => {
    for (const [now, why] of [
      [config({ baseRef: "HEAD" }), /WEAKER GATE "baseRef" changed/],
      [config({ baseRef: "master", contracts: false }), /WEAKER GATE "contracts" was turned off/],
    ] as const) {
      const r = repo(t);
      r.breakIt();
      r.write("kolid.json", now);
      r.commit("repair");
      const out = r.kolid(["check", "--ratchet"]);
      assert.equal(out.status, 1);
      assert.match(out.stderr, why);
    }
  });

  it("does not pass in a shallow clone", (t) => {
    const r = repo(t, config({ baseRef: "master" }));
    r.breakIt();
    r.write(".git/shallow", r.git("rev-parse", "HEAD"));
    const out = r.kolid(["check", "--ratchet"]);
    assert.equal(out.status, 1);
    assert.match(out.stderr, /shallow clone.*git fetch --unshallow/);
  });

  it("does not pass when the branch shares no history with its base", (t) => {
    const r = repo(t, config({ baseRef: "master" }));
    r.commit("base");
    r.git("checkout", "-q", "--orphan", "work");
    r.commit("start again");
    const out = r.kolid(["check", "--ratchet"]);
    assert.equal(out.status, 1);
    assert.match(out.stderr, /baseRef "master" shares no history with this branch/);
  });

  it("asks for a base only where one is needed", (t) => {
    assert.equal(repo(t).kolid(["check", "--ratchet"]).status, 0, "before the first commit");
    const bare = repo(t, null);
    bare.commit("base");
    assert.equal(bare.kolid(["check", "--ratchet"]).status, 0, "without kolid.json");
    const report = repo(t);
    report.commit("base");
    report.write("lint.sarif", '{"version":"2.1.0","runs":[]}');
    assert.equal(report.kolid(["check", "--ratchet", "--input", "lint.sarif"]).status, 0, "with a given report");
  });
});
