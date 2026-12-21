import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { runIndexCommand } from "../packages/cli/dist/commands/index-cmd.js";
import { runDiffCommand, runStatusCommand } from "../packages/cli/dist/commands/query-cmds.js";

const CLI_BIN = resolve("packages/cli/dist/bin.js");

function kolid(cwd: string, ...args: string[]) {
  return spawnSync(process.execPath, [CLI_BIN, ...args], { cwd, encoding: "utf8", timeout: 20000 });
}

async function statusJson(cwd: string) {
  const res = await runStatusCommand(cwd, { coverage: true, json: true });
  return JSON.parse(res.stdout) as {
    deltaFileCount: number;
    tombstoneCount: number;
    coverage: Record<string, unknown> & { zeroArtifactFiles: string[] };
    worktreeSync: { dirtyCount: number; state: string; driftFiles: string[] };
  };
}

const APP_V1 =
  'import { x } from "./missing";\n' +
  'import { chunk } from "lodash";\n' +
  'import { y } from "@/alias/thing";\n' +
  "export function app() { return x() + chunk() + y(); }\n";

describe("kolid status --coverage (honest 3-layer coverage)", () => {
  it("separates supported code from non-code, tracks graph quality, tombstones, and worktree drift", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kolid-coverage-"));
    try {
      await mkdir(join(dir, "src"), { recursive: true });
      await writeFile(join(dir, "src/app.ts"), APP_V1, "utf8");
      await writeFile(join(dir, "src/empty.ts"), "// intentionally empty\n", "utf8");
      await writeFile(join(dir, "main.go"), "package main\n\nfunc main() {}\n", "utf8");
      await writeFile(join(dir, "README.md"), "# demo\n", "utf8");
      await writeFile(join(dir, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0]));
      await writeFile(join(dir, "yarn.lock"), "# lock\n", "utf8");
      // Matches a supported extension but is a provider-excluded lockfile: non-code, not a coverage gap.
      await writeFile(join(dir, "package-lock.json"), '{"lockfileVersion":3}\n', "utf8");
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
      execFileSync("git", ["add", "."], { cwd: dir });
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@kolid.dev", "commit", "-qm", "init"], { cwd: dir });

      await runIndexCommand(dir, { progress: false });

      const plain = await runStatusCommand(dir);
      assert.deepEqual(plain.stdout.trimEnd().split("\n"), [
        "Base files: 3",
        "Delta files: 0",
        "Tombstones: 0",
        "Failed parses: 0",
      ]);

      const text = await runStatusCommand(dir, { coverage: true });
      assert.match(text.stdout, /coverage: files 3\/3 \(100\.0%\) · internal refs 0\.00% resolved \(2 left\) · 0 failed/);
      assert.match(text.stdout, /1 external calls · ts:2 go:1 \| skipped: 4 non-code \(\.json:1 \.lock:1 \.md:1\)/);

      // Real CLI flag wiring for `status --coverage --json`.
      const cli = kolid(dir, "status", "--coverage", "--json");
      assert.equal(cli.status, 0, cli.stderr);
      const first = JSON.parse(cli.stdout) as Awaited<ReturnType<typeof statusJson>>;
      assert.equal(first.coverage["supportedCoveragePct"], 100);
      assert.equal(first.coverage["trackedFileCount"], 7);
      assert.equal(first.coverage["supportedTrackedFileCount"], 3);
      assert.equal(first.coverage["unsupportedSkippedCount"], 4);
      assert.deepEqual(first.coverage["unindexedByExtension"], { ".json": 1, ".lock": 1, ".md": 1, ".png": 1 });
      assert.deepEqual(first.coverage["byDomain"], { ts: 2, go: 1 });
      assert.deepEqual(first.coverage.zeroArtifactFiles, ["src/empty.ts"]);
      assert.equal(first.coverage["unresolvedRefCount"], 3);
      assert.equal(first.coverage["internalUnresolvedRefCount"], 2, "./ and @/ refs are internal; lodash is external");
      assert.equal(first.coverage["externalRefCount"], 1);
      assert.equal(first.coverage["internalRefResolvedPct"], 0, "no edges yet both internal refs are unresolved");
      assert.deepEqual(first.worktreeSync, { dirtyCount: 0, state: "in-sync", driftFiles: [] });

      // Uncommitted edits are drift until a reconcile (diff/impact/hook) runs.
      await writeFile(join(dir, "src/app.ts"), 'import { x } from "./missing";\nexport function app() { return x(); }\n', "utf8");
      await unlink(join(dir, "src/empty.ts"));
      const drift = await statusJson(dir);
      assert.equal(drift.worktreeSync.state, "drift-detected");
      assert.deepEqual(drift.worktreeSync.driftFiles.sort(), ["src/app.ts", "src/empty.ts"]);

      await runDiffCommand(dir);
      const synced = await statusJson(dir);
      assert.deepEqual(synced.worktreeSync, { dirtyCount: 2, state: "in-sync", driftFiles: [] });
      assert.equal(synced.tombstoneCount, 2);
      // Tombstoned base rows no longer count; the delta version of app.ts does.
      assert.deepEqual(synced.coverage.zeroArtifactFiles, []);
      assert.equal(synced.coverage["totalIndexedFiles"], 2);
      assert.equal(synced.coverage["unresolvedRefCount"], 1);
      assert.equal(synced.coverage["internalUnresolvedRefCount"], 1);
      assert.equal(synced.coverage["coveredSupportedFileCount"], 2, "deleted tracked file is no longer covered");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects unknown status flags with exit 1 instead of ignoring them", () => {
    const res = kolid(process.cwd(), "status", "--coverag");
    assert.equal(res.status, 1);
    assert.equal(res.stdout, "");
    assert.match(res.stderr, /unknown option "--coverag"/);
  });
});
