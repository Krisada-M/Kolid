import { isDamagedStore, reconcileWorktree, removeStore, UnifiedReadView } from "@kolid/store";
import type { ResolvedWorktreeStorePaths } from "./graph-paths.js";

function isUnusable(baseDbPath: string): boolean {
  try {
    const view = new UnifiedReadView(baseDbPath);
    try {
      return view.isOutdated();
    } finally {
      view.close();
    }
  } catch (error) {
    if (isDamagedStore(error)) return true;
    throw error;
  }
}

export interface FreshGraphOptions {
  allowPlugins?: boolean | undefined;
  /** Draws the progress of a rebuild, for commands a person runs. */
  progress?: boolean | undefined;
  /** Told before the whole repository has to be read, which can take a while. */
  onRebuild?: (() => void) | undefined;
}

/**
 * Store paths of the worktree as it is now. A base that is missing, damaged, or written by another
 * version is built again: it holds nothing the repository does not say.
 */
export async function freshGraph(cwd: string, options: FreshGraphOptions = {}): Promise<ResolvedWorktreeStorePaths> {
  // Needs the parsers, so only this path loads them.
  const { resolveGraphContext, runIndexCommand } = await import("./index-cmd.js");
  const { onRebuild, progress = false, ...trust } = options;
  const plugins = options.allowPlugins === undefined ? undefined : trust;
  const rebuild = async (): Promise<ResolvedWorktreeStorePaths> => {
    onRebuild?.();
    await runIndexCommand(cwd, { progress, ...plugins });
    return (await resolveGraphContext(cwd, plugins)).paths;
  };
  const { paths, openRegistry } = await resolveGraphContext(cwd, plugins);
  if (!paths.baseExists || isUnusable(paths.baseDbPath)) return rebuild();
  const registry = await openRegistry();
  try {
    await reconcileWorktree({
      worktreeRoot: paths.worktreeRoot,
      baseDbPath: paths.baseDbPath,
      deltaDbPath: paths.deltaDbPath,
      baseSha: paths.baseSha,
      extractFile: (ctx) => registry.extractFile(ctx),
      loadResolvers: (files) => registry.loadProviders(files),
      resolveModule: (ctx) => registry.resolveModule(ctx),
      maxFileBytes: paths.config?.cache?.maxFileBytes,
    });
  } catch (error) {
    if (!isDamagedStore(error)) throw error;
    removeStore(paths.baseDbPath);
    return rebuild();
  }
  return paths;
}

/** Runs `use` on a current graph, once more on a new one if the store turns out to be damaged on the way. */
export async function withFreshGraph<T>(cwd: string, options: FreshGraphOptions, use: (paths: ResolvedWorktreeStorePaths) => T | Promise<T>): Promise<T> {
  const paths = await freshGraph(cwd, options);
  try {
    return await use(paths);
  } catch (error) {
    if (!isDamagedStore(error)) throw error;
    removeStore(paths.baseDbPath);
    removeStore(paths.deltaDbPath);
    return use(await freshGraph(cwd, options));
  }
}
