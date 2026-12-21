import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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

  it("matches protected paths and loads kolid.json from the repo root when cwd is a subdirectory", (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "kolid-hook-subdir-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const sub = path.join(root, "src");
    mkdirSync(path.join(root, ".git"));
    mkdirSync(sub);
    writeFileSync(path.join(root, "kolid.json"), JSON.stringify({ protectedPaths: ["secrets/**"] }));
    const run = (tool_name: string, tool_input: Record<string, string>) =>
      runPreToolHook({ tool_name, tool_input, cwd: sub }, sub);

    for (const filePath of [
      path.join(root, ".github/workflows/x.yml"),
      "../.github/workflows/x.yml",
      path.join(root, "secrets/key.pem"),
      "../secrets/key.pem",
    ]) {
      const res = run("Edit", { file_path: filePath });
      assert.equal(res.status, 2, `Expected block for ${filePath} (${res.stderr})`);
    }
    const bash = run("Bash", { command: `echo x > ${path.join(root, ".github/workflows/x.yml")}` });
    assert.equal(bash.status, 2, bash.stderr);
    const allowed = run("Edit", { file_path: path.join(sub, "index.ts") });
    assert.equal(allowed.status, 0, allowed.stderr);
  });

  it("lets the agent repair a conflicted or invalid kolid.json and blocks every other target", (t) => {
    const cwd = mkdtempSync(path.join(tmpdir(), "kolid-hook-config-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const edit = (filePath: string) => ({ tool_name: "Edit", tool_input: { file_path: filePath } });
    const bash = (command: string) => ({ tool_name: "Bash", tool_input: { command } });
    const conflicted = '{\n<<<<<<< HEAD\n"version": 1,\n=======\n"version": 1,\n>>>>>>> theirs\n"domains": {}}\n';
    for (const content of [conflicted, "{ invalid"]) {
      writeFileSync(path.join(cwd, "kolid.json"), content);
      for (const payload of [
        edit("kolid.json"),
        edit(path.join(cwd, "kolid.json")),
        { tool_name: "Write", tool_input: { file_path: "./kolid.json", content: "{}" } },
        bash("git checkout --theirs kolid.json"),
        bash("git restore --source=HEAD -- kolid.json"),
      ]) {
        const res = runPreToolHook(payload, cwd);
        assert.equal(res.status, 0, `Expected repair allowed: ${JSON.stringify(payload)} (${res.stderr})`);
        assert.match(res.stderr, /warning/);
      }
      for (const payload of [
        edit("src/index.ts"),
        edit(".env"),
        bash("git checkout --theirs kolid.json && rm -rf src"),
        bash("git checkout --theirs kolid.json src/index.ts"),
        bash("git checkout --theirs kolid.json > .env"),
        bash("rm kolid.json"),
        bash("echo hi"),
      ]) {
        const res = runPreToolHook(payload, cwd);
        assert.equal(res.status, 2, `Expected block: ${JSON.stringify(payload)} (${res.stderr})`);
      }
    }

    const linked = mkdtempSync(path.join(tmpdir(), "kolid-hook-link-"));
    t.after(() => rmSync(linked, { recursive: true, force: true }));
    writeFileSync(path.join(cwd, "kolid.json"), conflicted);
    symlinkSync(path.join(cwd, "kolid.json"), path.join(linked, "kolid.json"));
    const res = runPreToolHook(edit("kolid.json"), linked);
    assert.equal(res.status, 2, res.stderr);
    assert.match(res.stderr, /symlink/i);
  });
});
