import { existsSync } from "node:fs";
import {
  invokeKolidMcpTool,
  startMcpStdioServer,
  startStatelessMcpHttpServer,
} from "@kolid/mcp";
import { reconcileWorktree } from "@kolid/store";
import { resolveWorktreeStorePaths } from "./graph-paths.js";

async function ensureFreshOverlay(cwd: string, options?: { allowPlugins?: boolean }) {
  // Reconcile needs the provider registry, so load the ingest-backed index module only on this path.
  const { resolveGraphContext } = await import("./index-cmd.js");
  const { paths, usesPlugins, openRegistry } = await resolveGraphContext(cwd, options);
  if (!existsSync(paths.baseDbPath)) {
    throw new Error(
      usesPlugins
        ? `Trusted domain plugin store not found at ${paths.baseDbPath}. Run 'kolid index --allow-plugins' first.`
        : `Base store not found at ${paths.baseDbPath}. Run 'kolid index' first.`,
    );
  }
  const registry = await openRegistry();
  await reconcileWorktree({
    worktreeRoot: paths.worktreeRoot,
    baseDbPath: paths.baseDbPath,
    deltaDbPath: paths.deltaDbPath,
    baseSha: paths.baseSha,
    extractFile: (ctx) => registry.extractFile(ctx),
    loadResolvers: (paths) => registry.loadProviders(paths),
    resolveModule: (ctx) => registry.resolveModule(ctx),
    maxFileBytes: paths.config?.cache?.maxFileBytes,
  });
  return paths;
}

export async function runImpactCommand(
  cwd: string,
  target: string,
  options: { allowPlugins?: boolean } = {},
): Promise<{ exitCode: 0; stdout: string }> {
  const paths = await ensureFreshOverlay(cwd, options);
  const res = invokeKolidMcpTool(
    {
      worktreeRoot: paths.worktreeRoot,
      baseDbPath: paths.baseDbPath,
      deltaDbPath: paths.deltaDbPath,
    },
    "kolid_impact",
    { target },
  );
  return { exitCode: 0, stdout: res.text };
}

export async function runDiffCommand(
  cwd: string,
  options: { allowPlugins?: boolean } = {},
): Promise<{ exitCode: 0; stdout: string }> {
  const paths = await ensureFreshOverlay(cwd, options);
  const res = invokeKolidMcpTool(
    {
      worktreeRoot: paths.worktreeRoot,
      baseDbPath: paths.baseDbPath,
      deltaDbPath: paths.deltaDbPath,
    },
    "kolid_diff",
    {},
  );
  return { exitCode: 0, stdout: res.text };
}

export interface RunStatusOptions {
  coverage?: boolean | undefined;
  json?: boolean | undefined;
}

export async function runStatusCommand(
  cwd: string,
  options: RunStatusOptions = {},
): Promise<{ exitCode: 0; stdout: string }> {
  const paths = await resolveWorktreeStorePaths(cwd);
  if (!paths.baseExists) {
    return {
      exitCode: 0,
      stdout: options.json === true
        ? `${JSON.stringify({ indexed: false, expectedBaseDbPath: paths.indexBaseDbPath }, null, 2)}\n`
        : `[kolid status] Not indexed yet (expected ${paths.indexBaseDbPath}). Run 'kolid index'.\n`,
    };
  }
  const res = invokeKolidMcpTool(
    {
      worktreeRoot: paths.worktreeRoot,
      baseDbPath: paths.baseDbPath,
      deltaDbPath: existsSync(paths.deltaDbPath) ? paths.deltaDbPath : undefined,
    },
    "kolid_status",
    options.coverage === true ? { coverage: true } : {},
  );
  return {
    exitCode: 0,
    stdout: options.json === true ? `${JSON.stringify(res.structuredContent, null, 2)}\n` : res.text,
  };
}

export interface RunMcpOptions {
  http?: boolean | undefined;
  port?: number | undefined;
}

export async function runMcpCommand(cwd: string, options: RunMcpOptions = {}): Promise<void> {
  // Fail at startup, not on the first call, when nothing is indexed.
  await ensureFreshOverlay(cwd);
  // Serialized: parallel HTTP calls must not reconcile the same delta store at once.
  let previous: Promise<unknown> = Promise.resolve();
  const resolveContext = () => {
    const next = previous.then(async () => {
      const paths = await ensureFreshOverlay(cwd);
      return {
        worktreeRoot: paths.worktreeRoot,
        baseDbPath: paths.baseDbPath,
        deltaDbPath: paths.deltaDbPath,
      };
    });
    previous = next.catch(() => undefined);
    return next;
  };

  if (options.http === true) {
    const started = await startStatelessMcpHttpServer({
      host: "127.0.0.1",
      port: options.port ?? 0,
      resolveContext,
    });
    process.stderr.write(`[kolid mcp] listening on ${started.url}\n`);

    await new Promise<void>((resolve) => {
      const shutdown = () => {
        process.off("SIGINT", shutdown);
        process.off("SIGTERM", shutdown);
        started.server.close(() => resolve());
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
    return;
  }

  await startMcpStdioServer(resolveContext);
}
