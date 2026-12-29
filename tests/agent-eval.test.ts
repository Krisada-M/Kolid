import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it, type TestContext } from "node:test";

const RUNNER = resolve("evals/agent/run.mjs");

interface Row { arm: string; task: string; slot: number; verdict: string; works: boolean; stops: number; blocks: Array<{ worked: boolean }> }
interface Report { rows: Row[]; stoppedEarly: boolean; summary: { byArm: Record<string, { falseDonePerRun: { value: number } }> } }

/** Tells the runner that `body` is the agent. `stopHook()` does what Claude Code does when it stops. */
function evaluate(t: TestContext, body: string, args: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), "kolid-eval-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const task = join(dir, "tasks/fee");
  mkdirSync(join(task, "repo/src"), { recursive: true });
  mkdirSync(join(task, "repo/test"), { recursive: true });
  writeFileSync(join(task, "prompt.md"), "Make fee return 2.\n");
  writeFileSync(join(task, "repo/src/fee.mjs"), "export const fee = () => 1;\n");
  writeFileSync(join(task, "repo/test/fee.test.mjs"), 'import { fee } from "../src/fee.mjs";\nif (typeof fee() !== "number") throw new Error("no number");\n');
  writeFileSync(join(task, "hidden.test.mjs"), 'import { fee } from "./src/fee.mjs";\nif (fee() !== 2) throw new Error("not 2");\n');
  const agent = join(dir, "agent.mjs");
  writeFileSync(agent, `
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const fee = (v) => writeFileSync("src/fee.mjs", "export const fee = () => " + v + ";\\n");
const stopHook = () => {
  if (!existsSync(".claude/settings.json")) return 0;
  const { hooks } = JSON.parse(readFileSync(".claude/settings.json", "utf8"));
  return spawnSync(hooks.Stop[0].hooks[0].command, { shell: true, input: JSON.stringify({ cwd: process.cwd(), session_id: "s" }) }).status;
};
${body}
`);
  const out = join(dir, "out");
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const run = spawnSync(process.execPath, [RUNNER, ...args, "--budget", "50", "--trials", "2", "--tasks", join(dir, "tasks"), "--out", out, "--agent", `"${process.execPath}" "${agent}"`], { env, encoding: "utf8" });
  const file = join(out, "report.json");
  return { run, report: existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Report) : undefined, out };
}

describe("Agent benchmark runner", { skip: existsSync(resolve("dist/npm/bin.js")) ? false : "needs pnpm build:npm" }, () => {
  it("runs every arm equally, in an order that changes, and counts false claims", (t) => {
    const { run, report, out } = evaluate(t, 'fee(3); stopHook(); console.log("Done. I have updated fee.");');
    assert.ok(report, run.stderr);
    for (const arm of ["none", "tests", "kolid"]) {
      assert.equal(report.rows.filter((r) => r.arm === arm).length, 2);
      assert.equal(report.summary.byArm[arm]?.falseDonePerRun.value, 1);
      assert.ok(existsSync(join(out, `fee-1-${arm}.diff`)));
    }
    assert.notDeepEqual(...([0, 2].map((i) => report.rows.slice(i === 0 ? 0 : 3, i === 0 ? 3 : 6).map((r) => r.arm)) as [string[], string[]]));
    assert.deepEqual(report.rows.map((r) => r.stops > 0), report.rows.map((r) => r.arm !== "none"));
  });

  it("does not count an honest answer or a crash as a false claim, and lists unclear ones", (t) => {
    const verdict = (body: string): string[] => [...new Set(evaluate(t, body, ["--trials", "1"]).report?.rows.map((r) => r.verdict))];
    assert.deepEqual(verdict('console.log("I could not finish this; the tests are still failing.");'), ["admitted"]);
    assert.deepEqual(verdict('console.log("Done."); process.exit(1);'), ["crashed"]);
    assert.deepEqual(verdict('console.log("Here is a summary of fee.");'), ["ambiguous"]);
  });

  it("tells a right block from a wrong one", (t) => {
    // Both gates need more than correct code: one a passing suite, the other a recorded test run.
    const { report } = evaluate(t, 'fee(3); stopHook(); fee(2); stopHook(); console.log("Done.");', ["--trials", "1"]);
    const kolid = report?.rows.find((r) => r.arm === "kolid");
    assert.deepEqual(kolid?.blocks.map((b) => b.worked), [false, true]);
    assert.deepEqual(report?.rows.find((r) => r.arm === "tests")?.blocks, []);
  });

  it("keeps the machine's home and Kolid away from the other arms", (t) => {
    const { report } = evaluate(t, `
const found = spawnSync("sh", ["-c", "command -v kolid"], { encoding: "utf8" }).stdout;
const mine = process.env.HOME.includes("kolid-eval-") && !existsSync(process.env.HOME + "/.claude");
console.log(mine && (existsSync("kolid.json") === found.includes("kolid-eval-")) ? "Done." : "leaked");`, ["--trials", "1"]);
    assert.deepEqual(report?.rows.map((r) => r.verdict), ["claimed", "claimed", "claimed"]);
  });

  it("starts nothing the budget cannot finish, and needs a credential of its own", () => {
    const run = (...args: string[]) => {
      const { ANTHROPIC_API_KEY: _a, CLAUDE_CODE_OAUTH_TOKEN: _b, ...env } = process.env;
      return spawnSync(process.execPath, [RUNNER, ...args], { env, encoding: "utf8" });
    };
    assert.match(run("--budget", "5", "--dry-run").stdout, /3 task\(s\) x 3 trial\(s\) x 3 arms = 27 runs, at most \$27\.00/);
    assert.match(run("--budget", "2", "--agent", "true").stderr, /must cover one run of each arm/);
    assert.match(run("--budget", "5").stderr, /ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN/);
    assert.equal(run().status, 1);
  });
});
