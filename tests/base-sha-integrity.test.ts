import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashContent, openReadOnlyDb, UnifiedReadView } from "../packages/store/dist/index.js";
import { invokeKolidMcpTool } from "../packages/mcp/dist/index.js";
import { runIndexCommand } from "../packages/cli/dist/commands/index-cmd.js";
import { runDiffCommand } from "../packages/cli/dist/commands/query-cmds.js";
import { resolveWorktreeStorePaths } from "../packages/cli/dist/commands/graph-paths.js";

const V1 = "export function alphaV1() { return 1; }\n";
const V2 = "export function alphaV2() { return 2; }\n";
const V3 = "export function alphaV3() { return 3; }\n";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@kolid.dev", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();
}

async function initRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "kolid-base-sha-"));
  git(dir, ["init", "-q", "-b", "main"]);
  await writeFile(join(dir, "a.ts"), V1, "utf8");
  git(dir, ["add", "."]);
  git(dir, ["commit", "-qm", "v1"]);
  return dir;
}

function baseFiles(dbPath: string): Map<string, string> {
  const db = openReadOnlyDb(dbPath);
  try {
    const rows = db.prepare("SELECT relative_path, content_hash FROM files").all();
    return new Map(rows.map((r) => [String(r["relative_path"]), String(r["content_hash"])]));
  } finally {
    db.close();
  }
}

function baseMetaSha(dbPath: string): string | undefined {
  const db = openReadOnlyDb(dbPath);
  try {
    return db.prepare("SELECT value FROM meta WHERE key = 'base_sha'").get()?.["value"] as string | undefined;
  } finally {
    db.close();
  }
}

async function digest(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

describe("P1-7 Base Store SHA integrity (base-<sha>.db vs working tree)", () => {
  it("builds base-<sha>.db from the commit only and routes dirty + untracked files into the delta", async () => {
    const dir = await initRepo();
    try {
      const headSha = git(dir, ["rev-parse", "HEAD"]);
      await writeFile(join(dir, "a.ts"), V2, "utf8");
      await writeFile(join(dir, "b.ts"), "export function betaUntracked() { return 0; }\n", "utf8");

      await runIndexCommand(dir, { progress: false });
      const paths = await resolveWorktreeStorePaths(dir);
      assert.equal(paths.baseExists, true);
      assert.equal(paths.indexBaseSha, headSha);
      assert.ok(paths.indexBaseDbPath.endsWith(`base-${headSha.slice(0, 12)}.db`));
      assert.equal(baseMetaSha(paths.indexBaseDbPath), headSha);

      const files = baseFiles(paths.indexBaseDbPath);
      assert.deepEqual([...files.keys()], ["a.ts"], "untracked b.ts must not enter the base store");
      assert.equal(files.get("a.ts"), hashContent(Buffer.from(V1)), "base a.ts must be the committed v1");

      const ctx = { worktreeRoot: dir, baseDbPath: paths.baseDbPath, deltaDbPath: paths.deltaDbPath };
      const mcp = invokeKolidMcpTool(ctx, "kolid_diff");
      assert.deepEqual(mcp.structuredContent["changes"], [
        { filePath: "a.ts", status: "modified" },
        { filePath: "b.ts", status: "added" },
      ]);

      const cli = await runDiffCommand(dir);
      assert.match(cli.stdout, /Changed files in delta overlay: 2/);
      assert.match(cli.stdout, /modified\s+a\.ts/);
      assert.match(cli.stdout, /added\s+b\.ts/);

      // A later edit only touches the delta overlay.
      const baseDigest = await digest(paths.indexBaseDbPath);
      await writeFile(join(dir, "a.ts"), V3, "utf8");
      const again = await runDiffCommand(dir);
      assert.match(again.stdout, /modified\s+a\.ts/);
      assert.equal(await digest(paths.indexBaseDbPath), baseDigest, "kolid diff must not rewrite base-<sha>.db");

      const view = new UnifiedReadView(paths.baseDbPath, paths.deltaDbPath);
      try {
        assert.equal(view.findNodesByUriOrName("alphaV3").length, 1);
        assert.equal(view.findNodesByUriOrName("alphaV2").length, 0);
        assert.equal(view.findNodesByUriOrName("alphaV1").length, 0, "tombstoned base symbol stays hidden");
      } finally {
        view.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reads a nearest ancestor snapshot but indexes into the exact merge-base snapshot", async () => {
    const dir = await initRepo();
    try {
      const firstSha = git(dir, ["rev-parse", "HEAD"]);
      await runIndexCommand(dir, { progress: false });
      const first = await resolveWorktreeStorePaths(dir);
      const firstDigest = await digest(first.indexBaseDbPath);

      await writeFile(join(dir, "c.ts"), "export function gammaCommitted() { return 3; }\n", "utf8");
      git(dir, ["add", "."]);
      git(dir, ["commit", "-qm", "c"]);
      const secondSha = git(dir, ["rev-parse", "HEAD"]);
      await writeFile(join(dir, "d.ts"), "export function deltaOnly() { return 4; }\n", "utf8");

      const fallback = await resolveWorktreeStorePaths(dir);
      assert.equal(fallback.baseSha, firstSha, "reads fall back to the verified ancestor snapshot");
      assert.equal(fallback.indexBaseSha, secondSha);
      assert.notEqual(fallback.indexBaseDbPath, fallback.baseDbPath);

      await runIndexCommand(dir, { progress: false });
      assert.equal(await digest(first.indexBaseDbPath), firstDigest, "fallback snapshot must never be a write target");
      assert.deepEqual([...baseFiles(first.indexBaseDbPath).keys()], ["a.ts"]);
      assert.deepEqual([...baseFiles(fallback.indexBaseDbPath).keys()].sort(), ["a.ts", "c.ts"]);
      assert.equal(baseMetaSha(fallback.indexBaseDbPath), secondSha);

      const bases = (await readdir(join(dir, ".git", "kolid", "bases"))).filter((n) => n.endsWith(".db"));
      assert.deepEqual(bases.sort(), [`base-${firstSha.slice(0, 12)}.db`, `base-${secondSha.slice(0, 12)}.db`].sort());

      const diff = await runDiffCommand(dir);
      assert.match(diff.stdout, /Changed files in delta overlay: 1/);
      assert.match(diff.stdout, /added\s+d\.ts/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
