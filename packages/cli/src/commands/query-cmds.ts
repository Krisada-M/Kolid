import { existsSync } from "node:fs";
import { invokeKolidMcpTool, startMcpStdioServer } from "@kolid/mcp";
import { reconcileWorktree } from "@kolid/store";
import { resolveWorktreeStorePaths } from "./graph-paths.js";
import { createDefaultDomainRegistry } from "./index-cmd.js";

async function ensureFreshOverlay(cwd: string) {
  const paths = await resolveWorktreeStorePaths(cwd);
  if (!existsSync(paths.baseDbPath)) {
    throw new Error(
      `Base store not found at ${paths.baseDbPath}. Run 'kolid index' first.`,
    );
  }
  const registry = await createDefaultDomainRegistry();
  await reconcileWorktree({
    worktreeRoot: paths.worktreeRoot,
    baseDbPath: paths.baseDbPath,
    deltaDbPath: paths.deltaDbPath,
    baseSha: paths.baseSha,
    extractFile: (ctx) => registry.extractFile(ctx),
  });
  return paths;
}

export async function runImpactCommand(
  cwd: string,
  target: string,
): Promise<{ exitCode: 0; stdout: string }> {
  const paths = await ensureFreshOverlay(cwd);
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

export async function runDiffCommand(cwd: string): Promise<{ exitCode: 0; stdout: string }> {
  const paths = await ensureFreshOverlay(cwd);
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

export async function runStatusCommand(cwd: string): Promise<{ exitCode: 0; stdout: string }> {
  const paths = await resolveWorktreeStorePaths(cwd);
  if (!existsSync(paths.baseDbPath)) {
    return {
      exitCode: 0,
      stdout: `[kolid status] Not indexed yet (expected ${paths.baseDbPath}). Run 'kolid index'.\n`,
    };
  }
  const res = invokeKolidMcpTool(
    {
      worktreeRoot: paths.worktreeRoot,
      baseDbPath: paths.baseDbPath,
      deltaDbPath: existsSync(paths.deltaDbPath) ? paths.deltaDbPath : undefined,
    },
    "kolid_status",
    {},
  );
  return { exitCode: 0, stdout: res.text };
}

export async function runMcpCommand(cwd: string): Promise<void> {
  const paths = await ensureFreshOverlay(cwd);
  startMcpStdioServer({
    worktreeRoot: paths.worktreeRoot,
    baseDbPath: paths.baseDbPath,
    deltaDbPath: paths.deltaDbPath,
  });
}
