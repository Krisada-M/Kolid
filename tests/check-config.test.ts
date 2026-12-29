import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it, type TestContext } from "node:test";

const CLI = resolve("packages/cli/dist/bin.js");

/** A repository whose only finding is a warning: a file of 25 lines where 20 are allowed. */
function repo(t: TestContext, sarif: object = {}) {
  const root = mkdtempSync(join(tmpdir(), "kolid-check-"));
  const cache = mkdtempSync(join(tmpdir(), "kolid-check-cache-"));
  t.after(() => [root, cache].forEach((d) => rmSync(d, { recursive: true, force: true })));
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root, stdio: "pipe" });
  write("kolid.json", JSON.stringify({ version: 1, baseRef: "main", domains: {}, sarif, style: { constraints: { maxFileLines: 20 } } }));
  write("a.ts", Array.from({ length: 25 }, (_, i) => `export const a${i} = ${i};\n`).join(""));
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "base");
  const env = { ...process.env, CLAUDE_PROJECT_DIR: "", XDG_CACHE_HOME: cache, NODE_NO_WARNINGS: "1" };
  const kolid = (args: string[], input = "") => spawnSync(process.execPath, [CLI, ...args], { cwd: root, env, encoding: "utf8", input });
  const stop = () => kolid(["hook", "stop"], JSON.stringify({ cwd: root, session_id: "s" }));
  return { root, write, kolid, stop, has: (path: string) => existsSync(join(root, path)) };
}

const report = (level: string) => JSON.stringify({
  version: "2.1.0",
  runs: [{
    tool: { driver: { name: "lint" } },
    results: [{ ruleId: "r", level, message: { text: "m" }, locations: [{ physicalLocation: { artifactLocation: { uri: "a.ts" }, region: { startLine: 1 } } }] }],
  }],
});

describe("kolid check follows kolid.json", () => {
  it("blocks on the severity the Stop hook blocks on", (t) => {
    const strict = repo(t, { failOnSeverity: "warning" });
    assert.equal(strict.stop().status, 2);
    assert.equal(strict.kolid(["check"]).status, 1);

    const lenient = repo(t, { failOnSeverity: "error" });
    assert.equal(lenient.stop().status, 0);
    assert.equal(lenient.kolid(["check"]).status, 0);
  });

  it("reads and writes the baseline where the Stop hook reads it", (t) => {
    const r = repo(t, { failOnSeverity: "warning", baselinePath: "quality/debt.sarif" });
    r.kolid(["check", "--update-baseline", "--allow-settings-change"]);
    assert.ok(r.has("quality/debt.sarif"));
    assert.ok(!r.has(".kolid/baseline.sarif"));
    const again = r.kolid(["check", "--allow-settings-change"]);
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /new=0 blocking=0 unchanged=1/);
  });

  it("holds a report given with --input to the same settings", (t) => {
    const r = repo(t, { failOnSeverity: "warning", baselinePath: "quality/debt.sarif" });
    r.write("lint.sarif", report("warning"));
    assert.equal(r.kolid(["check", "--input", "lint.sarif"]).status, 1);
    r.kolid(["check", "--input", "lint.sarif", "--update-baseline"]);
    assert.ok(r.has("quality/debt.sarif"));
    assert.equal(r.kolid(["check", "--input", "lint.sarif"]).status, 0);
  });

  it("lets a flag win over kolid.json", (t) => {
    const r = repo(t, { failOnSeverity: "warning", baselinePath: "quality/debt.sarif" });
    assert.equal(r.kolid(["check", "--fail-on", "error"]).status, 0);
    r.kolid(["check", "--update-baseline", "--baseline", "mine.sarif"]);
    assert.ok(r.has("mine.sarif"));
    assert.ok(!r.has("quality/debt.sarif"));
  });

  it("says what does not block, and how to list it", (t) => {
    const r = repo(t);
    const { status, stdout } = r.kolid(["check"]);
    assert.equal(status, 0);
    assert.match(stdout, /^\[kolid check\] new=1 blocking=0 /);
    assert.match(stdout, /1 not blocking: kolid\/style-max-file-lines \(1\)\. List: kolid check --fail-on warning/);
    const listed = r.kolid(["check", "--fail-on", "warning"]);
    assert.match(listed.stderr, /a\.ts/);
    assert.doesNotMatch(listed.stdout, /not blocking/);
  });

  it("does not offer a list that --fail-on warning would not give", (t) => {
    const r = repo(t);
    r.write("lint.sarif", report("note"));
    const { stdout } = r.kolid(["check", "--input", "lint.sarif"]);
    assert.match(stdout, /1 not blocking: r \(1\)\n/);
    assert.doesNotMatch(stdout, /List:/);
  });
});
