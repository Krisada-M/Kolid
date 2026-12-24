import { existsSync } from "node:fs";
import {
  invokeKolidMcpTool,
  startMcpStdioServer,
  startStatelessMcpHttpServer,
  type KolidMcpToolName,
  type McpServerContext,
} from "@kolid/mcp";
import { kolidVersion } from "../version.js";
import { freshGraph, withFreshGraph } from "./fresh-graph.js";
import { resolveWorktreeStorePaths, type ResolvedWorktreeStorePaths } from "./graph-paths.js";

const contextOf = ({ worktreeRoot, baseDbPath, deltaDbPath }: ResolvedWorktreeStorePaths): McpServerContext => ({ worktreeRoot, baseDbPath, deltaDbPath });

const announceRebuild = (): void => {
  process.stderr.write("kolid: no usable index, building it now...\n");
};

async function runQuery(cwd: string, tool: KolidMcpToolName, args: Record<string, unknown>, options: { allowPlugins?: boolean }): Promise<{ exitCode: 0; stdout: string }> {
  const { text } = await withFreshGraph(cwd, { ...options, progress: true, onRebuild: announceRebuild }, (paths) => invokeKolidMcpTool(contextOf(paths), tool, args));
  return { exitCode: 0, stdout: text };
}

export function runImpactCommand(cwd: string, target: string, options: { allowPlugins?: boolean } = {}): Promise<{ exitCode: 0; stdout: string }> {
  return runQuery(cwd, "kolid_impact", { target }, options);
}

export function runDiffCommand(cwd: string, options: { allowPlugins?: boolean } = {}): Promise<{ exitCode: 0; stdout: string }> {
  return runQuery(cwd, "kolid_diff", {}, options);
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

/** Below the time limit agents commonly put on one tool call. */
const BUILD_PATIENCE_MS = 25_000;

export interface RunMcpOptions {
  http?: boolean | undefined;
  port?: number | undefined;
}

export async function runMcpCommand(cwd: string, options: RunMcpOptions = {}): Promise<void> {
  // Serialized: parallel HTTP calls must not reconcile the same delta store at once.
  let previous: Promise<unknown> = Promise.resolve();
  let building = false;
  /**
   * The server starts whatever state the index is in, because an agent that sees it exit loses the
   * tools for the whole session. A first index may outlast the agent's patience, so a call that has
   * waited long enough is told to come back; the work goes on meanwhile.
   */
  const resolveContext = async (): Promise<McpServerContext> => {
    const next = previous.then(async () => {
      try {
        return contextOf(await freshGraph(cwd, { onRebuild: () => void (building = true) }));
      } finally {
        building = false;
      }
    });
    previous = next.catch(() => undefined);
    let timer: NodeJS.Timeout | undefined;
    const patience = new Promise<never>((_, reject) => {
      const check = (): void => {
        if (building) reject(new Error("Kolid is reading this repository for the first time. Ask again in a minute."));
        else timer = setTimeout(check, 1000);
      };
      timer = setTimeout(check, BUILD_PATIENCE_MS);
    });
    try {
      return await Promise.race([next, patience]);
    } finally {
      clearTimeout(timer);
    }
  };
  const version = kolidVersion();

  if (options.http === true) {
    const started = await startStatelessMcpHttpServer({
      host: "127.0.0.1",
      port: options.port ?? 0,
      resolveContext,
      version,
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

  await startMcpStdioServer(resolveContext, version);
}
