import { buildBaseStore, pruneBaseSnapshotsLru } from "@kolid/store";
import { LazyDomainRegistry } from "@kolid/ingest";
import { resolveWorktreeStorePaths } from "./graph-paths.js";
import { createIndexProgressRenderer } from "./progress.js";

export async function createDefaultDomainRegistry(): Promise<LazyDomainRegistry> {
  const registry = new LazyDomainRegistry();

  registry.register({
    id: "ts",
    canHandle: (p) => /\.(ts|tsx|mts|cts|js|jsx)$/.test(p),
    load: async () => {
      const { TsDomainProvider } = await import("@kolid/pack-ts");
      return new TsDomainProvider();
    },
  });

  registry.register({
    id: "sql",
    canHandle: (p) => p.toLowerCase().endsWith(".sql"),
    load: async () => {
      const { SqlDomainProvider } = await import("@kolid/pack-sql");
      return new SqlDomainProvider();
    },
  });

  registry.register({
    id: "json",
    canHandle: (p) => p.endsWith(".json"),
    load: async () => {
      const { JsonDomainProvider } = await import("@kolid/pack-json");
      return new JsonDomainProvider();
    },
  });

  registry.register({
    id: "rust",
    canHandle: (p) => p.endsWith(".rs") || p.endsWith("Cargo.toml"),
    load: async () => {
      const { RustDomainProvider } = await import("@kolid/pack-rust");
      return new RustDomainProvider();
    },
  });

  return registry;
}

export interface RunIndexOptions {
  progress?: boolean | undefined;
}

export async function runIndexCommand(
  cwd: string,
  options: RunIndexOptions = {},
): Promise<{ exitCode: 0; stdout: string }> {
  const paths = await resolveWorktreeStorePaths(cwd);
  const registry = await createDefaultDomainRegistry();
  const start = performance.now();

  const progress = createIndexProgressRenderer({
    enabled: options.progress,
  });

  let report: { indexedFiles: number; failedFiles: number; retriedRefs: number };
  try {
    report = await buildBaseStore({
      repoRoot: paths.worktreeRoot,
      baseDbPath: paths.baseDbPath,
      extractFile: (ctx) => registry.extractFile(ctx),
      onProgress: (event) => progress.update(event),
    });

    await pruneBaseSnapshotsLru(paths.cacheRoot, 3);
  } finally {
    progress.stop();
  }

  const elapsedMs = Math.round(performance.now() - start);
  return {
    exitCode: 0,
    stdout:
      `❖ [kolid index] indexed=${report.indexedFiles} failed=${report.failedFiles} retriedRefs=${report.retriedRefs} (${elapsedMs}ms)\n` +
      `  ╰─ store=${paths.baseDbPath}${paths.usedFallback ? " (WSL/XDG fallback)" : ""}\n`,
  };
}
