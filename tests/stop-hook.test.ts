import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { evaluateStopHook } from "../packages/harness/dist/stop-hook.js";

describe("kolid hook stop", () => {
  it("loads kolid.json and the baseline from the repo root when cwd is a subdirectory", (t) => {
    const root = mkdtempSync(join(tmpdir(), "kolid-stop-root-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const sub = join(root, "src/deep");
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(root, "kolid.json"), JSON.stringify({
      version: 1,
      domains: {},
      style: { constraints: { forbidAny: true } },
    }));
    writeFileSync(join(root, "src/legacy.ts"), "export const legacy: any = 1;\n");
    execFileSync("git", ["init", "-q"], { cwd: root });
    const kolid = (cwd: string, args: string[], input = "") =>
      spawnSync(process.execPath, [resolve("packages/cli/dist/bin.js"), ...args], {
        cwd,
        input,
        encoding: "utf8",
        timeout: 10000,
      });
    const stop = () => kolid(sub, ["hook", "stop"], JSON.stringify({ cwd: sub }));
    assert.equal(kolid(root, ["check", "--update-baseline"]).status, 1);

    const baselined = stop();
    assert.equal(baselined.status, 0, baselined.stderr);

    writeFileSync(join(root, "src/added.ts"), "export const added: any = 2;\n");
    const blocked = stop();
    assert.equal(blocked.status, 2, blocked.stderr);
    assert.match(blocked.stderr, /src\/added\.ts/);
    assert.doesNotMatch(blocked.stderr, /legacy/);
  });
});

describe("Stop Hook & Anti-Loop Guard (Ticket #2)", () => {
  it("blocks with exit 2 when new SARIF violations exist", async () => {
    const decision = await evaluateStopHook(
      { stop_hook_active: false },
      {
        maxRetries: 2,
        runCheck: async () => ({
          passed: false,
          blockingCount: 2,
          shrunkCount: 0,
          details: ["NEW [error] biome/noEval at src/x.ts"],
        }),
      },
    );

    assert.equal(decision.exitCode, 2);
    assert.equal(decision.skippedDueToLoopGuard, false);
    assert.match(decision.stderr, /BLOCKED: 2 new SARIF/);
  });

  it("exits 0 when SARIF ratchet passes", async () => {
    const decision = await evaluateStopHook(
      { stop_hook_active: false },
      {
        maxRetries: 2,
        runCheck: async () => ({
          passed: true,
          blockingCount: 0,
          shrunkCount: 1,
          details: [],
        }),
      },
    );

    assert.equal(decision.exitCode, 0);
    assert.match(decision.stderr, /shrunk baseline by 1/);
  });

  it("prevents infinite stop loops once retry_count reaches maxRetries", async () => {
    let checkCalled = false;
    const decision = await evaluateStopHook(
      { stop_hook_active: true, retry_count: 2 },
      {
        maxRetries: 2,
        runCheck: async () => {
          checkCalled = true;
          return { passed: false, blockingCount: 1, shrunkCount: 0, details: [] };
        },
      },
    );

    assert.equal(checkCalled, false);
    assert.equal(decision.exitCode, 0);
    assert.equal(decision.skippedDueToLoopGuard, true);
    assert.match(decision.stderr, /Loop guard reached/);
  });
});
