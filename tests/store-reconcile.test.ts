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

  it("recomputes delta status and tombstones against a switched base without re-parsing", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "kolid-base-switch-"));
    const stores = await mkdtemp(join(tmpdir(), "kolid-base-switch-db-"));
    t.after(async () => {
      await rm(dir, { recursive: true, force: true });
      await rm(stores, { recursive: true, force: true });
    });
    git(dir, ["init", "-b", "main"]);
    git(dir, ["config", "user.email", "test@kolid.dev"]);
    git(dir, ["config", "user.name", "Kolid Test"]);

    const registry = new LazyDomainRegistry();
    registry.registerEager(new TsDomainProvider());
    const extractFile = (ctx: Parameters<typeof registry.extractFile>[0]) => registry.extractFile(ctx);
    const write = (name: string, fn: string) => writeFile(join(dir, name), `export function ${fn}() {}\n`, "utf8");
    const buildAtHead = async (name: string) => {
      const baseSha = git(dir, ["rev-parse", "HEAD"]);
      const baseDbPath = join(stores, name);
      await buildBaseStore({ repoRoot: dir, baseDbPath, baseSha, extractFile });
      return { baseDbPath, baseSha };
    };
    const deltaDbPath = join(stores, "delta.db");
    const reconcile = (base: { baseDbPath: string; baseSha: string }) =>
      reconcileWorktree({ worktreeRoot: dir, deltaDbPath, extractFile, ...base });

    // Base A tracks `dropped.ts` only; the delta holds it as modified and `landed.ts` as added.
    await write("dropped.ts", "droppedOld");
    git(dir, ["add", "."]);
    git(dir, ["commit", "-m", "a"]);
    const baseA = await buildAtHead("a.db");
    await write("dropped.ts", "droppedNew");
    await write("landed.ts", "landedNew");
    await reconcile(baseA);

    // Base B holds an older `landed.ts` and no `dropped.ts`; the files on disk do not change.
    await write("landed.ts", "landedOld");
    git(dir, ["add", "landed.ts"]);
    git(dir, ["rm", "-q", "--cached", "dropped.ts"]);
    git(dir, ["commit", "-m", "b"]);
    const baseB = await buildAtHead("b.db");
    await write("landed.ts", "landedNew");
    const report = await reconcile(baseB);
    assert.equal(report.parsed, 0);

    const view = new UnifiedReadView(baseB.baseDbPath, deltaDbPath);
    t.after(() => view.close());
    assert.deepEqual(
      view.getDeltaChanges().map((c) => [c.filePath, c.status]),
      [["dropped.ts", "added"], ["landed.ts", "modified"]],
    );
    assert.deepEqual([...view.getTombstones()], ["landed.ts"]);
    assert.deepEqual(view.findNodesByUriOrName("landedOld"), []);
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
