import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const CLI_BIN = fileURLToPath(new URL("../dist/npm/bin.js", import.meta.url));

it("meets p95 < 40 ms across 100 cold starts of the bundled PreToolUse hook", () => {
  const samples: number[] = [];
  const payload = JSON.stringify({
    tool_name: "Bash",
    tool_input: { command: "echo hello && ls -la" },
    cwd: REPO_ROOT,
  });

  for (let i = 0; i < 100; i++) {
    const start = performance.now();
    const res = spawnSync(process.execPath, [CLI_BIN, "hook", "pre-tool"], {
      cwd: REPO_ROOT,
      input: payload,
      encoding: "utf8",
      timeout: 5000,
    });
    samples.push(performance.now() - start);
    assert.equal(res.status, 0, `Expected exit 0 on benchmark run ${i}, got ${res.status} (${res.stderr})`);
  }

  samples.sort((a, b) => a - b);
  const p50 = samples[49]!;
  const p95 = samples[94]!;
  const max = samples[99]!;
  console.log(
    `pre-tool benchmark (100 subprocess runs): p50=${p50.toFixed(2)}ms p95=${p95.toFixed(2)}ms max=${max.toFixed(2)}ms`,
  );
  assert.ok(p95 < 40, `Expected p95 < 40 ms, got ${p95.toFixed(2)} ms`);
});
