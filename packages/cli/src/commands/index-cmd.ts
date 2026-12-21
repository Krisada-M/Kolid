import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  buildBaseStore,
  listTrackedFiles,
  pruneBaseSnapshotsLru,
  reconcileWorktree,
  selectNearestBaseSnapshot,
  UnifiedReadView,
  type ExtractFileFn,
  type ResolveModuleFn,
  type StoreCoverageSummary,
} from "@kolid/store";
import { formatCoverageLines } from "@kolid/mcp";
import { resolveSafeRepoModulePath } from "@kolid/kernel";
import { LazyDomainRegistry, registerDomainPlugins } from "@kolid/ingest";
// Plain constant (no parser/WASM): coverage metadata must name excluded files without loading the provider.
import { EXCLUDED_LOCKFILES } from "@kolid/pack-json";
import { readKolidConfig, type KolidPluginConfig } from "@kolid/harness";
import { resolveWorktreeStorePaths, type ResolvedWorktreeStorePaths } from "./graph-paths.js";
import { createIndexProgressRenderer } from "./progress.js";

function readTrustedDomainPlugins(cwd: string, allowPlugins?: boolean): readonly KolidPluginConfig[] {
  if (allowPlugins !== true && process.env["KOLID_ALLOW_PLUGINS"] !== "1") return [];
  return readKolidConfig(cwd)?.plugins?.filter((plugin) => plugin.type === "domain" && plugin.enabled !== false) ?? [];
}

export async function createDefaultDomainRegistry(
  options?: { cwd?: string | undefined; allowPlugins?: boolean | undefined },
): Promise<LazyDomainRegistry> {
  const cwd = options?.cwd ?? process.cwd();
  return createDomainRegistry(cwd, readTrustedDomainPlugins(cwd, options?.allowPlugins));
}

async function createDomainRegistry(cwd: string, plugins: readonly KolidPluginConfig[]): Promise<LazyDomainRegistry> {
  const registry = new LazyDomainRegistry();

  registry.register({
    id: "ts",
    extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx"],
    canHandle: (p) => /\.(ts|tsx|mts|cts|js|jsx)$/.test(p),
    load: async () => {
      const { TsDomainProvider } = await import("@kolid/pack-ts");
      return new TsDomainProvider();
    },
  });

  registry.register({
    id: "sql",
    extensions: [".sql"],
    canHandle: (p) => p.toLowerCase().endsWith(".sql"),
    load: async () => {
      const { SqlDomainProvider } = await import("@kolid/pack-sql");
      return new SqlDomainProvider();
    },
  });

  registry.register({
    id: "json",
    extensions: [".json"],
    excludedFileNames: EXCLUDED_LOCKFILES,
    canHandle: (p) => p.endsWith(".json"),
    load: async () => {
      const { JsonDomainProvider } = await import("@kolid/pack-json");
      return new JsonDomainProvider();
    },
  });

  registry.register({
    id: "rust",
    extensions: [".rs"],
    fileNames: ["Cargo.toml"],
    canHandle: (p) => p.endsWith(".rs") || p.endsWith("Cargo.toml"),
    load: async () => {
      const { RustDomainProvider } = await import("@kolid/pack-rust");
      return new RustDomainProvider();
    },
  });

  registry.register({
    id: "go",
    extensions: [".go"],
    fileNames: ["go.mod"],
    canHandle: (p) => p.endsWith(".go") || /(?:^|[/\\])go\.mod$/.test(p),
    load: async () => {
      // Load Go code only after a Go file reaches the registry.
      const { GoDomainProvider } = await import("@kolid/pack-go");
      return new GoDomainProvider();
    },
  });

  if (plugins.length) await registerDomainPlugins(registry, cwd, plugins);
  return registry;
}

export async function resolveGraphContext(
  cwd: string,
  options?: { allowPlugins?: boolean | undefined },
): Promise<{
  paths: ResolvedWorktreeStorePaths;
  usesPlugins: boolean;
  openRegistry: () => Promise<LazyDomainRegistry>;
}> {
  const paths = await resolveWorktreeStorePaths(cwd);
  const { worktreeRoot } = paths;
  const plugins = options === undefined ? [] : readTrustedDomainPlugins(worktreeRoot, options.allowPlugins);
  const openRegistry = () => createDomainRegistry(worktreeRoot, plugins);
  if (!plugins.length) return { paths, usesPlugins: false, openRegistry };

  const entries = await Promise.all(plugins.map(async ({ id, module }) => {
    const modulePath = await resolveSafeRepoModulePath(worktreeRoot, module);
    const digest = createHash("sha256").update(await readFile(modulePath)).digest("hex");
    return [id, module, modulePath, digest];
  }));
  const namespace = createHash("sha256").update(JSON.stringify([worktreeRoot, entries])).digest("hex");
  const cacheRoot = join(paths.cacheRoot, "domains", namespace);
  const base = await selectNearestBaseSnapshot({ worktreeRoot, cacheRoot });
  return {
    paths: {
      ...paths,
      cacheRoot,
      baseSha: base.sha,
      baseDbPath: base.dbPath,
      baseExists: base.exists,
      indexBaseSha: base.targetSha,
      indexBaseDbPath: base.targetDbPath,
      isShallow: base.isShallow,
      deltaDbPath: join(paths.cacheRoot, "worktrees", `wt-${paths.worktreeHash}`, "domains", namespace, "delta.db"),
    },
    usesPlugins: true,
    openRegistry,
  };
}

export interface RunIndexOptions {
  progress?: boolean | undefined;
  allowPlugins?: boolean | undefined;
}

export async function runIndexCommand(
  cwd: string,
  options: RunIndexOptions = {},
): Promise<{ exitCode: 0; stdout: string }> {
  const { paths, openRegistry } = await resolveGraphContext(cwd, options);
  const registry = await openRegistry();
  const start = performance.now();

  const progress = createIndexProgressRenderer({
    enabled: options.progress,
  });

  const matchers = registry.getMatcherMetadata();
  const extractFile: ExtractFileFn = (ctx) => registry.extractFile(ctx);
  const resolveModule: ResolveModuleFn = (ctx) => registry.resolveModule(ctx);
  let report: { indexedFiles: number; failedFiles: number; retriedRefs: number };
  try {
    // Always rebuild the exact merge-base snapshot from committed content; never a fallback SHA.
    report = await buildBaseStore({
      repoRoot: paths.worktreeRoot,
      baseDbPath: paths.indexBaseDbPath,
      baseSha: paths.indexBaseSha,
      meta: {
        supported_extensions: JSON.stringify(matchers.extensions),
        supported_filenames: JSON.stringify(matchers.fileNames),
        excluded_filenames: JSON.stringify(matchers.excludedFileNames),
      },
      extractFile,
      resolveModule,
      onProgress: (event) => progress.update(event),
    });
    // Uncommitted and untracked work lives in the delta overlay against the clean base.
    await reconcileWorktree({
      worktreeRoot: paths.worktreeRoot,
      baseDbPath: paths.indexBaseDbPath,
      deltaDbPath: paths.deltaDbPath,
      baseSha: paths.indexBaseSha,
      extractFile,
      resolveModule,
      loadResolvers: (relativePaths) => registry.loadProviders(relativePaths),
    });

    await pruneBaseSnapshotsLru(paths.cacheRoot, 3);
  } finally {
    progress.stop();
  }

  const elapsedMs = Math.round(performance.now() - start);
  // Same source of truth as `kolid status --coverage`.
  const view = new UnifiedReadView(paths.indexBaseDbPath, paths.deltaDbPath);
  let coverage: StoreCoverageSummary;
  try {
    coverage = view.getCoverageSummary(listTrackedFiles(paths.worktreeRoot));
  } finally {
    view.close();
  }
  const [supportedLine, graphLine] = formatCoverageLines(coverage);
  return {
    exitCode: 0,
    stdout:
      `❖ [kolid index] indexed=${report.indexedFiles} failed=${report.failedFiles} retriedRefs=${report.retriedRefs} (${elapsedMs}ms)\n` +
      `  ╰─ store=${paths.indexBaseDbPath}${paths.usedFallback ? " (WSL/XDG fallback)" : ""}\n` +
      `  ${supportedLine}\n` +
      `  ${graphLine}\n`,
  };
}
