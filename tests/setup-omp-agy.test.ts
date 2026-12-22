import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_BIN = path.join(REPO_ROOT, "packages/cli/dist/bin.js");
const EXPECTED_SKILLS = ["kolid", "kolid-slice", "kolid-build", "kolid-review", "kolid-qa"];

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runSetup(args: string[], options: { cwd: string; home: string; bin?: string }) {
  return spawnSync(process.execPath, [options.bin ?? CLI_BIN, "setup", ...args], {
    cwd: options.cwd,
    env: { ...process.env, HOME: options.home },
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

describe("kolid setup omp|agy|all", () => {
  it("configures global omp stdio MCP + 5 skills while preserving existing servers and 0600 mode", () => {
    const home = makeTempDir("kolid-setup-home-");
    const cwd = makeTempDir("kolid-setup-cwd-");
    const ompAgentDir = path.join(home, ".omp", "agent");
    fs.mkdirSync(ompAgentDir, { recursive: true });
    const mcpPath = path.join(ompAgentDir, "mcp.json");
    fs.writeFileSync(
      mcpPath,
      JSON.stringify(
        {
          $schema: "https://example.com/mcp-schema.json",
          mcpServers: {
            existing: { type: "http", url: "https://example.com/mcp", headers: { Authorization: "Bearer secret" } },
          },
        },
        null,
        2,
      ) + "\n",
      { encoding: "utf8", mode: 0o600 },
    );

    const res = runSetup(["omp"], { cwd, home });
    assert.equal(res.status, 0, `Expected exit 0, stderr=${res.stderr}`);

    const parsed = JSON.parse(fs.readFileSync(mcpPath, "utf8")) as {
      $schema: string;
      mcpServers: Record<string, unknown>;
    };
    assert.equal(parsed.$schema, "https://example.com/mcp-schema.json");
    assert.deepEqual(parsed.mcpServers["existing"], {
      type: "http",
      url: "https://example.com/mcp",
      headers: { Authorization: "Bearer secret" },
    });
    assert.deepEqual(parsed.mcpServers["kolid"], {
      type: "stdio",
      command: "kolid",
      args: ["mcp"],
    });
    assert.equal(fs.statSync(mcpPath).mode & 0o777, 0o600, "Must preserve 0600 permissions");

    for (const skill of EXPECTED_SKILLS) {
      const skillFile = path.join(ompAgentDir, "skills", skill, "SKILL.md");
      assert.equal(fs.existsSync(skillFile), true, `Expected installed skill ${skillFile}`);
    }

    // Re-running is idempotent
    const second = runSetup(["omp"], { cwd, home });
    assert.equal(second.status, 0, `Expected idempotent exit 0, stderr=${second.stderr}`);
  });

  it("configures global agy HTTP MCP with serverUrl and preserves existing servers", () => {
    const home = makeTempDir("kolid-setup-home-");
    const cwd = makeTempDir("kolid-setup-cwd-");
    const agyDir = path.join(home, ".gemini", "config");
    fs.mkdirSync(agyDir, { recursive: true });
    const mcpPath = path.join(agyDir, "mcp_config.json");
    fs.writeFileSync(
      mcpPath,
      JSON.stringify({ mcpServers: { kaneo: { serverUrl: "https://projects.example/api/mcp" } } }, null, 2) + "\n",
      { encoding: "utf8", mode: 0o600 },
    );

    const res = runSetup(["agy", "--http", "3847"], { cwd, home });
    assert.equal(res.status, 0, `Expected exit 0, stderr=${res.stderr}`);

    const parsed = JSON.parse(fs.readFileSync(mcpPath, "utf8")) as { mcpServers: Record<string, unknown> };
    assert.deepEqual(parsed.mcpServers["kaneo"], { serverUrl: "https://projects.example/api/mcp" });
    assert.deepEqual(parsed.mcpServers["kolid"], { serverUrl: "http://127.0.0.1:3847/mcp" });
    assert.equal(fs.statSync(mcpPath).mode & 0o777, 0o600, "Must preserve 0600 permissions");

    for (const skill of EXPECTED_SKILLS) {
      assert.equal(fs.existsSync(path.join(agyDir, "skills", skill, "SKILL.md")), true);
    }
  });

  it("configures both targets in project scope with --project and writes nothing on --dry-run", () => {
    const home = makeTempDir("kolid-setup-home-");
    const cwd = makeTempDir("kolid-setup-cwd-");

    const dry = runSetup(["all", "--project", "--dry-run"], { cwd, home });
    assert.equal(dry.status, 0, `Expected dry-run exit 0, stderr=${dry.stderr}`);
    assert.match(dry.stdout, /\[dry-run\] kolid setup omp/);
    assert.match(dry.stdout, /\[dry-run\] kolid setup agy/);
    assert.equal(fs.existsSync(path.join(cwd, ".mcp.json")), false);
    assert.equal(fs.existsSync(path.join(cwd, ".agents", "mcp_config.json")), false);

    const res = runSetup(["all", "--project"], { cwd, home });
    assert.equal(res.status, 0, `Expected exit 0, stderr=${res.stderr}`);
    assert.equal(fs.existsSync(path.join(cwd, ".mcp.json")), true);
    assert.equal(fs.existsSync(path.join(cwd, ".agents", "mcp_config.json")), true);
    for (const skill of EXPECTED_SKILLS) {
      assert.equal(fs.existsSync(path.join(cwd, ".omp", "skills", skill, "SKILL.md")), true);
      assert.equal(fs.existsSync(path.join(cwd, ".agents", "skills", skill, "SKILL.md")), true);
    }
  });

  it("aborts atomically without modifying either target when one MCP config is malformed or symlinked", () => {
    const home = makeTempDir("kolid-setup-home-");
    const cwd = makeTempDir("kolid-setup-cwd-");
    const agyDir = path.join(home, ".gemini", "config");
    fs.mkdirSync(agyDir, { recursive: true });
    const badPath = path.join(agyDir, "mcp_config.json");
    const badBytes = Buffer.from("{ broken json", "utf8");
    fs.writeFileSync(badPath, badBytes);

    const res = runSetup(["all"], { cwd, home });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Invalid JSON/i);
    assert.equal(Buffer.compare(fs.readFileSync(badPath), badBytes), 0);
    assert.equal(fs.existsSync(path.join(home, ".omp", "agent", "mcp.json")), false);

    const realTarget = path.join(home, "real.json");
    fs.writeFileSync(realTarget, "{}\n", "utf8");
    const ompAgentDir = path.join(home, ".omp", "agent");
    fs.mkdirSync(ompAgentDir, { recursive: true });
    const symlinkPath = path.join(ompAgentDir, "mcp.json");
    fs.symlinkSync(realTarget, symlinkPath);

    const symRes = runSetup(["omp"], { cwd, home });
    assert.equal(symRes.status, 1);
    assert.match(symRes.stderr, /symlink/i);
    assert.equal(fs.lstatSync(symlinkPath).isSymbolicLink(), true);
  });

  it("rejects invalid targets and invalid --http ports", () => {
    const home = makeTempDir("kolid-setup-home-");
    const cwd = makeTempDir("kolid-setup-cwd-");

    assert.equal(runSetup([], { cwd, home }).status, 1);
    assert.equal(runSetup(["unknown"], { cwd, home }).status, 1);
    assert.equal(runSetup(["omp", "--http", "99999"], { cwd, home }).status, 1);
    assert.equal(runSetup(["agy", "--http"], { cwd, home }).status, 1);
  });
});

describe("kolid setup claude|codex|cursor", () => {
  const read = (...p: string[]) => fs.readFileSync(path.join(...p), "utf8");
  it("adds MCP, skills and the Stop hook next to the user's own settings, once", () => {
    const home = makeTempDir("kolid-setup-home-");
    const cwd = makeTempDir("kolid-setup-cwd-");
    fs.mkdirSync(path.join(cwd, ".codex"));
    fs.mkdirSync(path.join(cwd, ".cursor"));
    fs.writeFileSync(path.join(cwd, ".codex", "config.toml"), 'model = "x"\n[mcp_servers.other]\ncommand = "o"');
    fs.writeFileSync(path.join(cwd, ".cursor", "hooks.json"), JSON.stringify({ version: 1, hooks: { stop: [{ command: "mine" }] } }));
    for (const target of ["claude", "codex", "cursor"]) {
      const dry = runSetup([target, "--project", "--dry-run"], { cwd, home });
      assert.equal(dry.status, 0, dry.stderr);
    }
    assert.equal(fs.existsSync(path.join(cwd, ".mcp.json")), false);
    for (const target of ["claude", "codex", "cursor", "claude", "codex", "cursor"]) {
      const out = runSetup([target, "--project"], { cwd, home });
      assert.equal(out.status, 0, out.stderr);
    }
    assert.equal(read(cwd, ".codex", "config.toml"), 'model = "x"\n[mcp_servers.other]\ncommand = "o"\n\n[mcp_servers.kolid]\ncommand = "kolid"\nargs = ["mcp"]\n');
    assert.deepEqual(JSON.parse(read(cwd, ".codex", "hooks.json")), { hooks: { Stop: [{ hooks: [{ type: "command", command: "kolid hook stop" }] }] } });
    assert.deepEqual(JSON.parse(read(cwd, ".cursor", "hooks.json")).hooks.stop, [{ command: "mine" }, { command: "kolid hook stop --format cursor" }]);
    assert.deepEqual(JSON.parse(read(cwd, ".cursor", "mcp.json")).mcpServers.kolid, { command: "kolid", args: ["mcp"] });
    assert.equal(JSON.parse(read(cwd, ".claude", "settings.json")).hooks.Stop.length, 1);
    for (const dir of [".claude", ".agents", ".cursor"]) assert.ok(fs.existsSync(path.join(cwd, dir, "skills", "kolid", "SKILL.md")), dir);
  });

  it("changes nothing when a config cannot be merged safely", () => {
    const home = makeTempDir("kolid-setup-home-");
    const cwd = makeTempDir("kolid-setup-cwd-");
    fs.mkdirSync(path.join(cwd, ".codex"));
    fs.writeFileSync(path.join(cwd, ".codex", "config.toml"), 'mcp_servers = { other = { command = "o" } }\n');
    const out = runSetup(["codex", "--project"], { cwd, home });
    assert.equal(out.status, 1);
    assert.match(out.stderr, /by hand/);
    assert.equal(fs.existsSync(path.join(cwd, ".agents")), false);
  });
});
