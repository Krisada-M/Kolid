import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildBaseStore,
  isUnsafeWalMountPath,
  reconcileWorktree,
  resolveCacheRoot,
  UnifiedReadView,
} from "../packages/store/dist/index.js";
import { LazyDomainRegistry } from "../packages/ingest/dist/index.js";
import { TsDomainProvider } from "../packs/ts/dist/index.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("Store Base+Delta & Multi-Branch Reconcile (Ticket #3)", () => {
  it("detects WSL2 /mnt/c paths and auto-falls back to XDG_CACHE_HOME", () => {
    assert.equal(isUnsafeWalMountPath("/mnt/c/Users/dev/kolid"), true);
    assert.equal(isUnsafeWalMountPath("/home/dev/projects/kolid"), false);

    const res = resolveCacheRoot("/mnt/c/Users/dev/kolid", "/mnt/c/Users/dev/kolid/.git", {
      XDG_CACHE_HOME: "/tmp/kolid-xdg-test",
    });
    assert.equal(res.usedFallback, true);
    assert.ok(res.cacheRoot.startsWith("/tmp/kolid-xdg-test/kolid/"));
  });

  it("performs Zero-Parse Cleanup when a modified file reverts back to Base Store", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kolid-reconcile-"));
    try {
      git(dir, ["init", "-b", "main"]);
      git(dir, ["config", "user.email", "test@kolid.dev"]);
      git(dir, ["config", "user.name", "Kolid Test"]);

      await mkdir(join(dir, "src"), { recursive: true });
      const originalCode = "export function greet() { return 'hi'; }\n";
      await writeFile(join(dir, "src/greet.ts"), originalCode, "utf8");
      git(dir, ["add", "."]);
      git(dir, ["commit", "-m", "init"]);
      const baseSha = git(dir, ["rev-parse", "HEAD"]);

      const registry = new LazyDomainRegistry();
      registry.registerEager(new TsDomainProvider());

      const baseDbPath = join(dir, ".kolid", "base.db");
      const deltaDbPath = join(dir, ".kolid", "delta.db");

      await buildBaseStore({
        repoRoot: dir,
        baseDbPath,
        extractFile: (ctx) => registry.extractFile(ctx),
      });

      // Modify file in working tree -> parsed into delta + tombstone added
      await writeFile(
        join(dir, "src/greet.ts"),
        "export function greet() { return 'hello'; }\nexport function wave() { return greet(); }\n",
        "utf8",
      );

      const dirtyReport = await reconcileWorktree({
        worktreeRoot: dir,
        baseDbPath,
        deltaDbPath,
        baseSha,
        extractFile: (ctx) => registry.extractFile(ctx),
      });
      assert.equal(dirtyReport.parsed, 1);

      const viewDirty = new UnifiedReadView(baseDbPath, deltaDbPath);
      assert.equal(viewDirty.getTombstones().has("src/greet.ts"), true);
      assert.ok(viewDirty.findNodesByUriOrName("wave").length >= 1);
      viewDirty.close();

      // Revert file to match base -> Zero-Parse Cleanup (reverted = 1, parsed = 0)
      await writeFile(join(dir, "src/greet.ts"), originalCode, "utf8");

      const revertReport = await reconcileWorktree({
        worktreeRoot: dir,
        baseDbPath,
        deltaDbPath,
        baseSha,
        extractFile: (ctx) => registry.extractFile(ctx),
      });
      assert.equal(revertReport.reverted, 1);
      assert.equal(revertReport.parsed, 0);

      const viewClean = new UnifiedReadView(baseDbPath, deltaDbPath);
      assert.equal(viewClean.getTombstones().has("src/greet.ts"), false);
      assert.equal(viewClean.findNodesByUriOrName("wave").length, 0);
      assert.equal(viewClean.findNodesByUriOrName("greet").length, 1);
      viewClean.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
