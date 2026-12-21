import { describe, it, type TestContext } from "node:test";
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

/** A repo plus helpers that run the store the way the CLI does: a fresh lazy registry per run. */
async function storeFixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "kolid-edges-"));
  const stores = await mkdtemp(join(tmpdir(), "kolid-edges-db-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(stores, { recursive: true, force: true });
  });
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.email", "test@kolid.dev"]);
  git(dir, ["config", "user.name", "Kolid Test"]);

  const lazyRegistry = () => {
    const registry = new LazyDomainRegistry();
    registry.register({ id: "ts", canHandle: (p) => p.endsWith(".ts"), load: async () => new TsDomainProvider() });
    return registry;
  };
  const deltaDbPath = join(stores, "delta.db");
  const write = (name: string, source: string) => writeFile(join(dir, name), `${source}\n`, "utf8");
  const commit = (message: string, paths: string[]) => {
    git(dir, ["add", ...paths]);
    git(dir, ["commit", "-q", "-m", message]);
  };
  const buildAtHead = async (name: string) => {
    const registry = lazyRegistry();
    const base = { baseDbPath: join(stores, name), baseSha: git(dir, ["rev-parse", "HEAD"]) };
    await buildBaseStore({
      repoRoot: dir,
      ...base,
      extractFile: (ctx) => registry.extractFile(ctx),
      resolveModule: (ctx) => registry.resolveModule(ctx),
    });
    return base;
  };
  const reconcile = (base: { baseDbPath: string; baseSha: string }) => {
    const registry = lazyRegistry();
    return reconcileWorktree({
      worktreeRoot: dir,
      deltaDbPath,
      ...base,
      extractFile: (ctx) => registry.extractFile(ctx),
      loadResolvers: (paths) => registry.loadProviders(paths),
      resolveModule: (ctx) => registry.resolveModule(ctx),
    });
  };
  /** Callers of `ts://<target>` as the read path reports them. */
  const callers = (base: { baseDbPath: string }, target: string) => {
    const view = new UnifiedReadView(base.baseDbPath, deltaDbPath);
    try {
      return view.getIncomingEdges(`ts://${target}`).map((e) => e.sourceUri);
    } finally {
      view.close();
    }
  };
  return { dir, write, commit, buildAtHead, reconcile, callers };
}

const HELPER = "export function helper() {}";
const CALLER = 'import { helper } from "./util";\nexport function run() { helper(); }';

describe("Store Base+Delta & Multi-Branch Reconcile (Ticket #3)", () => {
  it("links a new base's unresolved refs to nodes already in the delta without re-parsing", async (t) => {
    const { dir, write, commit, buildAtHead, reconcile, callers } = await storeFixture(t);
    await write("app.ts", "export function run() {}");
    commit("a", ["app.ts"]);
    const baseA = await buildAtHead("a.db");
    await write("util.ts", HELPER);
    await reconcile(baseA);

    // Base B is built where `util.ts` does not exist, as another worktree sharing the store would.
    await write("app.ts", CALLER);
    commit("b", ["app.ts"]);
    await rm(join(dir, "util.ts"));
    const baseB = await buildAtHead("b.db");
    await write("util.ts", HELPER);

    const report = await reconcile(baseB);
    assert.equal(report.parsed, 0);
    assert.deepEqual(callers(baseB, "util.ts#helper"), ["ts://app.ts#run"]);
  });

  it("links the delta's own unresolved refs to a new base's nodes, skipping superseded ones", async (t) => {
    const { dir, write, commit, buildAtHead, reconcile, callers } = await storeFixture(t);
    await write("app.ts", "export function run() {}");
    await write("gone.ts", "export function gone() {}");
    commit("a", ["app.ts", "gone.ts"]);
    const baseA = await buildAtHead("a.db");
    // Both delta callers import modules that do not exist yet, so their refs stay unresolved.
    await write("app.ts", CALLER);
    await write("late.ts", 'import { gone } from "./moved";\nexport function late() { gone(); }');
    await reconcile(baseA);

    // Base B brings both modules, but its `moved.ts` is edited away again in this worktree.
    await write("util.ts", HELPER);
    await write("moved.ts", "export function gone() {}");
    commit("b", ["util.ts", "moved.ts"]);
    const baseB = await buildAtHead("b.db");
    await write("moved.ts", "export function other() {}");
    await reconcile(baseB);

    assert.deepEqual(callers(baseB, "util.ts#helper"), ["ts://app.ts#run"]);
    assert.deepEqual(callers(baseB, "moved.ts#gone"), []);
  });

  it("links a delta ref when a deleted base file is restored", async (t) => {
    const { dir, write, commit, buildAtHead, reconcile, callers } = await storeFixture(t);
    await write("util.ts", HELPER);
    commit("a", ["util.ts"]);
    const base = await buildAtHead("a.db");
    await rm(join(dir, "util.ts"));
    await write("app.ts", CALLER);
    await reconcile(base);

    await write("util.ts", HELPER);
    await reconcile(base);
    assert.deepEqual(callers(base, "util.ts#helper"), ["ts://app.ts#run"]);
  });

  /** Base holds a caller of the not-yet-existing `util.ts`; the delta then adds it. */
  async function linkedCaller(t: TestContext) {
    const fixture = await storeFixture(t);
    const { write, commit, buildAtHead, reconcile, callers } = fixture;
    await write("app.ts", CALLER);
    commit("a", ["app.ts"]);
    const base = await buildAtHead("a.db");
    await write("util.ts", HELPER);
    await reconcile(base);
    assert.deepEqual(callers(base, "util.ts#helper"), ["ts://app.ts#run"]);
    return { ...fixture, base };
  }

  it("drops the edge when the base caller is edited to remove the call, also after the target is re-parsed", async (t) => {
    const { write, reconcile, callers, base } = await linkedCaller(t);
    await write("app.ts", "export function run() {}");
    await reconcile(base);
    assert.deepEqual(callers(base, "util.ts#helper"), []);
    await write("util.ts", `${HELPER}\nexport function other() {}`);
    await reconcile(base);
    assert.deepEqual(callers(base, "util.ts#helper"), []);
  });

  it("keeps exactly one edge when the edited caller still makes the call", async (t) => {
    const { write, reconcile, callers, base } = await linkedCaller(t);
    await write("app.ts", `${CALLER}\nexport function extra() {}`);
    await write("util.ts", `${HELPER}\nexport function other() {}`);
    await reconcile(base);
    assert.deepEqual(callers(base, "util.ts#helper"), ["ts://app.ts#run"]);
  });

  it("restores the edge when the edited caller is reverted to the base", async (t) => {
    const { write, reconcile, callers, base } = await linkedCaller(t);
    await write("app.ts", "export function run() {}");
    await reconcile(base);
    await write("app.ts", CALLER);
    const report = await reconcile(base);
    assert.equal(report.parsed, 0);
    assert.deepEqual(callers(base, "util.ts#helper"), ["ts://app.ts#run"]);
  });

  it("drops the edge when the base caller is deleted", async (t) => {
    const { dir, reconcile, callers, base } = await linkedCaller(t);
    await rm(join(dir, "app.ts"));
    await reconcile(base);
    assert.deepEqual(callers(base, "util.ts#helper"), []);
  });

  it("drops the edge when the base switches to one without the call", async (t) => {
    const { write, commit, buildAtHead, reconcile, callers } = await linkedCaller(t);
    await write("app.ts", "export function run() {}");
    commit("b", ["app.ts"]);
    const baseB = await buildAtHead("b.db");
    await reconcile(baseB);
    assert.deepEqual(callers(baseB, "util.ts#helper"), []);
  });

  it("links refs through a barrel added later, from base and delta callers alike", async (t) => {
    const { dir, write, commit, buildAtHead, reconcile, callers } = await storeFixture(t);
    const caller = (fn: string) =>
      `import { starred, named } from "./kit";\nexport function ${fn}() { starred(); named(); }`;
    await write("app.ts", caller("run"));
    commit("a", ["app.ts"]);
    const base = await buildAtHead("a.db");
    await write("late.ts", caller("late"));
    await reconcile(base);

    await mkdir(join(dir, "kit"));
    await write("kit/star.ts", "export function starred() {}");
    await write("kit/named.ts", "export function named() {}");
    await write("kit/index.ts", 'export * from "./star";\nexport { named } from "./named";');
    await reconcile(base);

    for (const symbol of ["kit/index.ts#starred", "kit/index.ts#named"]) {
      assert.deepEqual(callers(base, symbol).sort(), ["ts://app.ts#run", "ts://late.ts#late"], symbol);
    }
    assert.ok(callers(base, "kit/star.ts#starred").includes("ts://kit/index.ts#starred"));
  });

  it("links a ref to an overloaded function, whose declarations share one symbol", async (t) => {
    const { write, commit, buildAtHead, reconcile, callers } = await storeFixture(t);
    await write("app.ts", CALLER);
    commit("a", ["app.ts"]);
    const base = await buildAtHead("a.db");
    await write(
      "util.ts",
      "export function helper(a: string): void;\nexport function helper(a: number): void;\nexport function helper() {}",
    );
    await reconcile(base);
    assert.deepEqual(callers(base, "util.ts#helper"), ["ts://app.ts#run"]);
  });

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

  it("links unresolved refs only to a symbol in the imported module, never to external ones", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "kolid-ref-module-"));
    const stores = await mkdtemp(join(tmpdir(), "kolid-ref-module-db-"));
    t.after(async () => {
      await rm(dir, { recursive: true, force: true });
      await rm(stores, { recursive: true, force: true });
    });
    git(dir, ["init", "-b", "main"]);
    git(dir, ["config", "user.email", "test@kolid.dev"]);
    git(dir, ["config", "user.name", "Kolid Test"]);
    await mkdir(join(dir, "src/lib"), { recursive: true });
    await mkdir(join(dir, "src/kit"), { recursive: true });
    await writeFile(join(dir, "tsconfig.json"), '{"compilerOptions":{"paths":{"@/*":["src/*"]}}}', "utf8");
    // A directory import must reach the index file added later, not the directory.
    await writeFile(join(dir, "src/kit/README.md"), "# kit\n", "utf8");
    await writeFile(
      join(dir, "src/app.ts"),
      [
        'import { map } from "lodash";',
        'import { debounce } from "lodash/debounce";',
        'import { pick } from "./other";',
        'import { helper } from "./util.js";',
        'import { build } from "./kit";',
        'import { thing } from "@/lib/thing";',
        "export function app() {",
        "  map(); debounce(); pick(); helper(); build(); thing();",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    git(dir, ["add", "."]);
    git(dir, ["commit", "-m", "init"]);
    const baseSha = git(dir, ["rev-parse", "HEAD"]);

    const registry = new LazyDomainRegistry();
    registry.registerEager(new TsDomainProvider());
    const extractFile = (ctx: Parameters<typeof registry.extractFile>[0]) => registry.extractFile(ctx);
    const baseDbPath = join(stores, "base.db");
    const deltaDbPath = join(stores, "delta.db");
    await buildBaseStore({ repoRoot: dir, baseDbPath, baseSha, extractFile });

    const added = {
      "src/local.ts": "map",
      "src/debounce.ts": "debounce",
      "src/elsewhere.ts": "pick",
      "src/util.ts": "helper",
      "src/kit/index.ts": "build",
      "src/lib/thing.ts": "thing",
    };
    for (const [path, fn] of Object.entries(added)) {
      await writeFile(join(dir, path), `export function ${fn}() {}\n`, "utf8");
    }
    await reconcileWorktree({
      worktreeRoot: dir,
      baseDbPath,
      deltaDbPath,
      baseSha,
      extractFile,
      resolveModule: (ctx) => registry.resolveModule(ctx),
    });

    const view = new UnifiedReadView(baseDbPath, deltaDbPath);
    t.after(() => view.close());
    const linked = Object.entries(added)
      .filter(([path, fn]) => view.getIncomingEdges(`ts://${path}#${fn}`).length > 0)
      .map(([path]) => path);
    assert.deepEqual(linked, ["src/util.ts", "src/kit/index.ts", "src/lib/thing.ts"]);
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
