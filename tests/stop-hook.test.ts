import { describe, it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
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
        env: { ...process.env, CLAUDE_PROJECT_DIR: "" },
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

describe("kolid hook stop loop guard", () => {
  it("counts blocks per session because Claude Code sends no retry_count", (t) => {
    const root = mkdtempSync(join(tmpdir(), "kolid-stop-retry-"));
    const cache = mkdtempSync(join(tmpdir(), "kolid-stop-cache-"));
    t.after(() => {
      rmSync(root, { recursive: true, force: true });
      rmSync(cache, { recursive: true, force: true });
    });
    const config = (stopMaxRetries: number) =>
      writeFileSync(join(root, "kolid.json"), JSON.stringify({
        version: 1,
        domains: {},
        style: { constraints: { forbidAny: true } },
        hooks: { stopMaxRetries },
      }));
    const source = join(root, "a.ts");
    const broken = () => writeFileSync(source, "export const a: any = 1;\n");
    const fixed = () => writeFileSync(source, "export const a = 1;\n");
    const stop = (session: string | undefined, stop_hook_active: boolean) =>
      spawnSync(process.execPath, [resolve("packages/cli/dist/bin.js"), "hook", "stop"], {
        cwd: root,
        env: { ...process.env, CLAUDE_PROJECT_DIR: "", XDG_CACHE_HOME: cache },
        input: JSON.stringify({ cwd: root, session_id: session, stop_hook_active }),
        encoding: "utf8",
        timeout: 10000,
      }).status;

    config(2);
    broken();
    assert.deepEqual([stop("s1", false), stop("s1", true), stop("s1", true)], [2, 2, 0]);
    assert.equal(stop("s2", true), 2, "another session starts its own count");
    assert.equal(stop("s1", false), 2, "a new stop chain starts over");

    config(1);
    assert.deepEqual([stop("s3", false), stop("s3", true)], [2, 0]);

    config(2);
    assert.equal(stop("s4", false), 2);
    fixed();
    assert.equal(stop("s4", true), 0);
    broken();
    assert.deepEqual([stop("s4", true), stop("s4", true), stop("s4", true)], [2, 2, 0], "a pass resets the count");

    assert.deepEqual([stop(undefined, false), stop(undefined, true)], [2, 0], "nothing to count: block once");

    writeFileSync(join(root, "kolid.json"), "{ invalid");
    assert.deepEqual([stop("s5", false), stop("s5", true), stop("s5", true)], [2, 2, 0], "errors are bounded too");
  });
});

describe("kolid hook stop root", () => {
  const CONFIG = JSON.stringify({ version: 1, domains: {}, style: { constraints: { forbidAny: true } } });
  const scratch = (t: TestContext) => {
    const dir = mkdtempSync(join(tmpdir(), "kolid-stop-which-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  };
  const write = (file: string, content: string) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@local", "-c", "protocol.file.allow=always", ...args], {
      cwd,
      stdio: "pipe",
    });
  /** Exit 2 means the gate found the project's config and its new finding. */
  const stop = (cwd: string, projectDir = "") =>
    spawnSync(process.execPath, [resolve("packages/cli/dist/bin.js"), "hook", "stop"], {
      cwd,
      env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir },
      input: JSON.stringify({ cwd }),
      encoding: "utf8",
      timeout: 10000,
    });
  const project = (root: string) => {
    write(join(root, "kolid.json"), CONFIG);
    write(join(root, "src/bad.ts"), "export const bad: any = 1;\n");
  };

  it("uses the superproject when cwd is inside a submodule", (t) => {
    const tmp = scratch(t);
    const library = join(tmp, "library");
    const root = join(tmp, "app");
    write(join(library, "lib.ts"), "export const lib = 1;\n");
    git(library, "init", "-q");
    git(library, "add", ".");
    git(library, "commit", "-qm", "lib");
    project(root);
    git(root, "init", "-q");
    git(root, "submodule", "add", "-q", library, "vendor/library");
    const res = stop(join(root, "vendor/library"));
    assert.equal(res.status, 2, res.stderr);
  });

  it("ignores a stray `.git` below the repository", (t) => {
    const root = scratch(t);
    project(root);
    git(root, "init", "-q");
    mkdirSync(join(root, "src/.git"));
    const res = stop(join(root, "src"));
    assert.equal(res.status, 2, res.stderr);
  });

  it("uses CLAUDE_PROJECT_DIR for a project without `.git`, and cwd when it is unset", (t) => {
    const root = scratch(t);
    project(root);
    const fromSubdirectory = stop(join(root, "src"), root);
    assert.equal(fromSubdirectory.status, 2, fromSubdirectory.stderr);
    const fromRoot = stop(root);
    assert.equal(fromRoot.status, 2, fromRoot.stderr);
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
