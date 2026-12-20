import fs from "node:fs";
import path from "node:path";
import { DEFAULT_PROTECTED_PATHS, evaluatePreToolUse } from "@kolid/harness/policy";

function loadProtectedPaths(cwd: string): readonly string[] {
  const configPath = path.join(cwd, "kolid.json");
  try {
    if (!fs.existsSync(configPath)) return DEFAULT_PROTECTED_PATHS;
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as unknown;
    if (
      typeof raw === "object" &&
      raw !== null &&
      "protectedPaths" in raw &&
      Array.isArray((raw as { protectedPaths: unknown }).protectedPaths)
    ) {
      const list = (raw as { protectedPaths: unknown[] }).protectedPaths;
      if (list.every((item): item is string => typeof item === "string")) {
        return [...new Set([...DEFAULT_PROTECTED_PATHS, ...list])];
      }
    }
  } catch {
    return DEFAULT_PROTECTED_PATHS;
  }
  return DEFAULT_PROTECTED_PATHS;
}

function loadCheckConfig(cwd: string): {
  baselinePath: string;
  failOnSeverity?: "error" | "warning" | undefined;
  tools: Array<{ name: string; command: string; enabled?: boolean | undefined }>;
} {
  const defaults = { baselinePath: ".kolid/baseline.sarif", tools: [] as Array<{ name: string; command: string; enabled?: boolean | undefined }> };
  const configPath = path.join(cwd, "kolid.json");
  try {
    if (!fs.existsSync(configPath)) return defaults;
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as Record<string, unknown>;
    const sarif =
      typeof raw.sarif === "object" && raw.sarif !== null
        ? (raw.sarif as Record<string, unknown>)
        : undefined;
    const baselinePath =
      typeof sarif?.baselinePath === "string" ? sarif.baselinePath : defaults.baselinePath;
    const failOnSeverity =
      sarif?.failOnSeverity === "error" || sarif?.failOnSeverity === "warning"
        ? sarif.failOnSeverity
        : undefined;
    const tools: Array<{ name: string; command: string; enabled?: boolean | undefined }> = [];
    if (Array.isArray(sarif?.tools)) {
      for (const item of sarif.tools) {
        if (
          typeof item === "object" &&
          item !== null &&
          typeof (item as { name?: unknown }).name === "string" &&
          typeof (item as { command?: unknown }).command === "string"
        ) {
          const tool = item as { name: string; command: string; enabled?: unknown };
          tools.push({
            name: tool.name,
            command: tool.command,
            enabled: typeof tool.enabled === "boolean" ? tool.enabled : undefined,
          });
        }
      }
    }
    return { baselinePath, failOnSeverity, tools };
  } catch {
    return defaults;
  }
}

export async function runHookCommand(args: readonly string[], cwd: string = process.cwd()): Promise<number> {
  const event = args[0];

  if (event === "pre-tool") {
    let rawInput = "";
    try {
      rawInput = fs.readFileSync(0, "utf8");
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      process.stderr.write(`kolid hook pre-tool: failed to read stdin: ${detail}\n`);
      return 2;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawInput);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      process.stderr.write(`kolid hook pre-tool: invalid JSON payload: ${detail}\n`);
      return 2;
    }

    const protectedPaths = loadProtectedPaths(cwd);
    const decision = evaluatePreToolUse(payload, { cwd, protectedPaths });
    if (!decision.allow) {
      process.stderr.write(`kolid hook pre-tool: ${decision.reason ?? "blocked"}\n`);
    }
    return decision.exitCode;
  }

  if (event === "stop") {
    let payload: {
      stop_hook_active?: boolean | undefined;
      retry_count?: number | undefined;
      session_id?: string | undefined;
      cwd?: string | undefined;
    } = {};
    try {
      const raw = fs.readFileSync(0, "utf8").trim();
      if (raw.length > 0) payload = JSON.parse(raw) as typeof payload;
    } catch {
      payload = {};
    }
    const effectiveCwd = typeof payload.cwd === "string" ? payload.cwd : cwd;
    const cfg = loadCheckConfig(effectiveCwd);
    const [{ evaluateStopHook }, { runCheckCommand }] = await Promise.all([
      import("@kolid/harness"),
      import("./check.js"),
    ]);
    const decision = await evaluateStopHook(payload, {
      runCheck: async () => {
        const outcome = await runCheckCommand({
          cwd: effectiveCwd,
          baselinePath: cfg.baselinePath,
          failOnSeverity: cfg.failOnSeverity,
          ratchet: true,
          tools: cfg.tools,
        });
        return {
          passed: outcome.exitCode === 0,
          blockingCount: outcome.blockingCount,
          shrunkCount: outcome.shrunkCount,
          details: outcome.stderr.trim().length > 0 ? outcome.stderr.trim().split("\n") : [],
        };
      },
    });
    if (decision.stderr.length > 0) {
      process.stderr.write(decision.stderr);
    }
    return decision.exitCode;
  }

  if (event === "post-tool") {
    let editedFile = "";
    try {
      const raw = fs.readFileSync(0, "utf8").trim();
      if (raw.length > 0) {
        const parsed = JSON.parse(raw) as { tool_input?: { file_path?: unknown } };
        if (typeof parsed.tool_input?.file_path === "string") {
          editedFile = parsed.tool_input.file_path;
        }
      }
    } catch {
      return 0;
    }
    if (editedFile.length === 0) return 0;
    const { evaluatePostToolHook } = await import("@kolid/harness");
    const decision = await evaluatePostToolHook(editedFile, async () => []);
    if (decision.stdout.length > 0) {
      process.stdout.write(decision.stdout);
    }
    return decision.exitCode;
  }

  if (event === "worktree-remove") {
    const cacheRoot = args[1] ?? path.join(cwd, ".kolid");
    const worktreeHash = args[2] ?? "";
    if (worktreeHash.length === 0) return 0;
    const { runWorktreeRemoveHook } = await import("@kolid/harness");
    await runWorktreeRemoveHook(cacheRoot, worktreeHash);
    return 0;
  }

  process.stderr.write(`kolid hook: unsupported event "${event ?? ""}"\n`);
  return 1;
}
