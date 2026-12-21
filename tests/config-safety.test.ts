import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { validateKolidConfig } from "../packages/harness/dist/config-safety.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_BIN = path.join(REPO_ROOT, "packages/cli/dist/bin.js");

const tempDirs: string[] = [];

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kolid-init-test-"));
  tempDirs.push(dir);
  return dir;
}

describe("deprecated post-tool surface", () => {
  it("keeps `hook post-tool` a silent exit 0 and accepts, but no longer writes, postToolBudgetMs", () => {
    const dir = makeTempRepo();
    const hook = spawnSync(process.execPath, [CLI_BIN, "hook", "post-tool"], {
      cwd: dir,
      input: JSON.stringify({ tool_input: { file_path: "a.ts" } }),
      encoding: "utf8",
      timeout: 5000,
    });
    assert.deepEqual([hook.status, hook.stdout, hook.stderr], [0, "", ""]);

    assert.equal(runInit(dir).status, 0);
    const config = JSON.parse(fs.readFileSync(path.join(dir, "kolid.json"), "utf8")) as {
      hooks: Record<string, number>;
    };
    assert.equal("postToolBudgetMs" in config.hooks, false);
    config.hooks["postToolBudgetMs"] = 300;
    assert.equal(validateKolidConfig(config).valid, true);
  });
});

function runInit(cwd: string) {
  return spawnSync(process.execPath, [CLI_BIN, "init"], {
    cwd,
    encoding: "utf8",
    timeout: 5000,
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("kolid init zero-destructive config safety", () => {
  it("aborts without modifying a single byte when .claude/settings.json has merge conflict markers", () => {
    const repo = makeTempRepo();
    const claudeDir = path.join(repo, ".claude");
    fs.mkdirSync(claudeDir, { recursive: true });
    const settingsPath = path.join(claudeDir, "settings.json");

    const original = Buffer.from(
      [
        "{",
        "<<<<<<< HEAD",
        '  "model": "sonnet"',
        "=======",
        '  "model": "opus"',
        ">>>>>>> feature/new-hook",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(settingsPath, original);

    const res = runInit(repo);
    assert.notEqual(res.status, 0, "Expected kolid init to fail on merge conflict markers");
    assert.match(
      `${res.stdout}\n${res.stderr}`,
      /conflict/i,
      "Expected diagnostic message mentioning conflict marker",
    );

    const after = fs.readFileSync(settingsPath);
    assert.equal(Buffer.compare(original, after), 0, "Original file bytes must not change");
  });

  it("aborts without modifying symlink or target when .claude/settings.json is a symlink", () => {
    const repo = makeTempRepo();
    const targetPath = path.join(repo, "real-settings.json");
    const originalTarget = Buffer.from('{\n  "permissions": { "allow": ["Read"] }\n}\n', "utf8");
    fs.writeFileSync(targetPath, originalTarget);

    const claudeDir = path.join(repo, ".claude");
    fs.mkdirSync(claudeDir, { recursive: true });
    const settingsPath = path.join(claudeDir, "settings.json");
    fs.symlinkSync(targetPath, settingsPath);

    const res = runInit(repo);
    assert.notEqual(res.status, 0, "Expected kolid init to abort when settings.json is a symlink");
    assert.match(
      `${res.stdout}\n${res.stderr}`,
      /symlink/i,
      "Expected diagnostic message mentioning symlink",
    );

    assert.equal(fs.lstatSync(settingsPath).isSymbolicLink(), true, "Symlink must remain intact");
    assert.equal(fs.readlinkSync(settingsPath), targetPath, "Symlink target must remain unchanged");
    const afterTarget = fs.readFileSync(targetPath);
    assert.equal(Buffer.compare(originalTarget, afterTarget), 0, "Target file bytes must not change");
  });

  it("aborts without modifying a single byte when .claude/settings.json contains invalid JSON", () => {
    const repo = makeTempRepo();
    const claudeDir = path.join(repo, ".claude");
    fs.mkdirSync(claudeDir, { recursive: true });
    const settingsPath = path.join(claudeDir, "settings.json");

    const original = Buffer.from('{ "hooks": { "PreToolUse": [unquoted] } }\n', "utf8");
    fs.writeFileSync(settingsPath, original);

    const res = runInit(repo);
    assert.notEqual(res.status, 0, "Expected kolid init to abort on malformed JSON");
    assert.match(
      `${res.stdout}\n${res.stderr}`,
      /invalid json|parse/i,
      "Expected diagnostic message mentioning invalid JSON parse failure",
    );
    const after = fs.readFileSync(settingsPath);
    assert.equal(Buffer.compare(original, after), 0, "Malformed JSON file must remain byte-identical");
  });

  it("creates schema-valid kolid.json and merges .claude/settings.json idempotently without absolute paths", () => {
    const repo = makeTempRepo();
    const claudeDir = path.join(repo, ".claude");
    fs.mkdirSync(claudeDir, { recursive: true });
    const settingsPath = path.join(claudeDir, "settings.json");
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({ customKey: "keep-me", hooks: { PreToolUse: [] } }, null, 2),
      "utf8",
    );

    const first = runInit(repo);
    assert.equal(first.status, 0, `Expected kolid init to succeed, stderr=${first.stderr}`);

    const kolidConfigPath = path.join(repo, "kolid.json");
    assert.equal(fs.existsSync(kolidConfigPath), true, "Expected kolid.json to be created");
    const kolidConfig = JSON.parse(fs.readFileSync(kolidConfigPath, "utf8")) as Record<string, unknown>;
    assert.equal(kolidConfig.version, 1);
    assert.equal(typeof kolidConfig.domains, "object");
    assert.equal(fs.readFileSync(kolidConfigPath, "utf8").includes(repo), false, "No absolute repo path in kolid.json");

    const rawSettings = fs.readFileSync(settingsPath, "utf8");
    assert.equal(rawSettings.includes(repo), false, "No absolute repo path in .claude/settings.json");
    const merged = JSON.parse(rawSettings) as {
      customKey: string;
      hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }> };
    };
    assert.equal(merged.customKey, "keep-me");
    assert.equal(merged.hooks.PreToolUse.length, 1);

    const second = runInit(repo);
    assert.equal(second.status, 0, `Expected idempotent kolid init to succeed, stderr=${second.stderr}`);
    const mergedAgain = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as {
      hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }> };
    };
    assert.equal(mergedAgain.hooks.PreToolUse.length, 1, "Hook registration must be idempotent");
  });

  it("creates only kolid.json when .claude directory is absent unless --claude is passed", () => {
    const repo = makeTempRepo();

    const first = runInit(repo);
    assert.equal(first.status, 0, `Expected kolid init to succeed, stderr=${first.stderr}`);
    assert.equal(fs.existsSync(path.join(repo, "kolid.json")), true);
    assert.equal(
      fs.existsSync(path.join(repo, ".claude")),
      false,
      "kolid init must not create untracked .claude/ when .claude does not exist",
    );

    const withClaude = spawnSync(process.execPath, [CLI_BIN, "init", "--claude"], {
      cwd: repo,
      encoding: "utf8",
      timeout: 5000,
    });
    assert.equal(withClaude.status, 0);
    assert.equal(fs.existsSync(path.join(repo, ".claude", "settings.json")), true);
  });
});
