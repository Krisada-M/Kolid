import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { evaluateStopHook } from "../packages/harness/dist/stop-hook.js";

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
