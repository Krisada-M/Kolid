import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_BIN = path.join(REPO_ROOT, "packages/cli/dist/bin.js");

function runPreToolHook(payload: unknown, cwd = REPO_ROOT) {
  const input = typeof payload === "string" ? payload : JSON.stringify(payload);
  return spawnSync(process.execPath, [CLI_BIN, "hook", "pre-tool"], {
    cwd,
    input,
    encoding: "utf8",
    timeout: 5000,
  });
}

describe("kolid hook pre-tool", () => {
  const blockedFileEdits = [
    ".env",
    ".env.local",
    ".env.production",
    "apps/api/.env",
    "./.env.secret",
    ".kolid/baseline.sarif",
    "src/../.kolid/baseline.sarif",
    ".github/workflows/ci.yml",
    ".github/workflows/nested/deploy.yml",
    ".claude/settings.json",
    ".claude/settings.local.json",
    ".claude/hooks/pre-tool.sh",
    ".git/hooks/pre-commit",
    ".husky/pre-commit",
  ];

  for (const filePath of blockedFileEdits) {
    it(`blocks Edit targeting protected path: ${filePath}`, () => {
      const res = runPreToolHook({
        tool_name: "Edit",
        tool_input: { file_path: filePath },
        cwd: REPO_ROOT,
      });
      assert.equal(res.status, 2, `Expected exit 2 for ${filePath}, got ${res.status} (${res.stderr})`);
    });
  }

  const blockedBashCommands = [
    "echo SECRET=1 > .env",
    "echo SECRET=1 >> .env.local",
    "rm -rf .github/workflows/ci.yml",
    "sed -i 's/a/b/' .kolid/baseline.sarif",
    "cp evil.json .claude/settings.json",
    "mv .claude/settings.local.json /tmp/bak",
    "cat payload | tee .kolid/baseline.sarif",
    'FOO=1 sh -c "truncate -s 0 .env.production"',
    `bash -c 'printf x > ".github/workflows/release.yml"'`,
    'touch ".claude/hooks/bypass.sh"',
    "rm -f foo/../.env",
    `echo nope > ${path.join(REPO_ROOT, ".env")}`,
    "cp .env.example .env.local",
  ];

  for (const command of blockedBashCommands) {
    it(`blocks Bash command mutating protected path: ${command}`, () => {
      const res = runPreToolHook({
        tool_name: "Bash",
        tool_input: { command },
        cwd: REPO_ROOT,
      });
      assert.equal(res.status, 2, `Expected exit 2 for "${command}", got ${res.status} (${res.stderr})`);
    });
  }

  const allowedPayloads = [
    { tool_name: "Edit", tool_input: { file_path: "src/index.ts" } },
    { tool_name: "Bash", tool_input: { command: "ls -la" } },
    { tool_name: "Bash", tool_input: { command: "git status" } },
    { tool_name: "Bash", tool_input: { command: 'echo ".env"' } },
    { tool_name: "Bash", tool_input: { command: "cat .kolid/baseline.sarif" } },
    { tool_name: "Bash", tool_input: { command: "grep -n on .github/workflows/ci.yml" } },
    { tool_name: "Bash", tool_input: { command: "cp .env.example src/sample.txt" } },
  ];

  for (const payload of allowedPayloads) {
    it(`allows safe invocation: ${JSON.stringify(payload)}`, () => {
      const res = runPreToolHook({ ...payload, cwd: REPO_ROOT });
      assert.equal(res.status, 0, `Expected exit 0 for ${JSON.stringify(payload)}, got ${res.status} (${res.stderr})`);
    });
  }

  it("fails closed (exit 2) on malformed JSON stdin", () => {
    const res = runPreToolHook("{not-valid-json");
    assert.equal(res.status, 2, `Expected exit 2 on malformed JSON, got ${res.status}`);
  });

  it("meets p95 < 40 ms budget across 100 real subprocess invocations", () => {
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
      const elapsed = performance.now() - start;
      assert.equal(res.status, 0, `Expected exit 0 on benchmark run ${i}, got ${res.status} (${res.stderr})`);
      samples.push(elapsed);
    }

    samples.sort((a, b) => a - b);
    const p50 = samples[49] ?? 0;
    const p95 = samples[94] ?? 0;
    const max = samples[99] ?? 0;
    console.log(
      `pre-tool benchmark (100 subprocess runs): p50=${p50.toFixed(2)}ms p95=${p95.toFixed(2)}ms max=${max.toFixed(2)}ms`,
    );
    assert.ok(p95 < 40, `Expected p95 < 40 ms, got ${p95.toFixed(2)} ms`);
  });
});
