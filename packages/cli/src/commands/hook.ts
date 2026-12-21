import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertNotSymlink,
  ConfigSafetyError,
  readKolidConfig,
  readSafeJsonObject,
} from "@kolid/harness/config-safety";
import { DEFAULT_PROTECTED_PATHS, evaluatePreToolUse, targetsOnlyFile } from "@kolid/harness/policy";

interface ProtectedPathsState {
  paths: readonly string[];
  brokenConfig?: string;
}

/**
 * Symlinked or non-regular configs throw (fail closed). Broken content (conflict markers, invalid JSON)
 * keeps the default protected paths and reports `brokenConfig` so only a repair of the file is allowed.
 */
function loadProtectedPaths(configPath: string): ProtectedPathsState {
  const stat = assertNotSymlink(configPath);
  if (stat === null) return { paths: DEFAULT_PROTECTED_PATHS };
  if (!stat.isFile()) throw new ConfigSafetyError(`Refusing to read non-regular file: ${configPath}`);
  let paths: unknown;
  try {
    const config = readSafeJsonObject(configPath);
    paths = config.exists ? config.data["protectedPaths"] : undefined;
  } catch (err) {
    if (err instanceof ConfigSafetyError) return { paths: DEFAULT_PROTECTED_PATHS, brokenConfig: err.message };
    throw err;
  }
  if (Array.isArray(paths) && paths.every((item): item is string => typeof item === "string")) {
    return { paths: [...new Set([...DEFAULT_PROTECTED_PATHS, ...paths])] };
  }
  return { paths: DEFAULT_PROTECTED_PATHS };
}

/**
 * The project the stop gate audits: `CLAUDE_PROJECT_DIR`, else the outermost superproject of
 * `cwd`'s Git repository, else `cwd`. Git ignores a `.git` that is not a repository.
 */
function stopRoot(cwd: string): string {
  const projectDir = process.env["CLAUDE_PROJECT_DIR"];
  if (projectDir) return path.resolve(projectDir);
  const revParse = (dir: string, flag: string): string => {
    try {
      const out = execFileSync("git", ["rev-parse", flag], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      return out.trim();
    } catch {
      return "";
    }
  };
  let root = revParse(cwd, "--show-toplevel");
  if (root === "") return cwd;
  for (let parent = revParse(root, "--show-superproject-working-tree"); parent !== ""; ) {
    root = parent;
    parent = revParse(root, "--show-superproject-working-tree");
  }
  return root;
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

    /** Broken configs met on the way, by path. */
    const broken = new Map<string, string>();
    let decision;
    try {
      decision = evaluatePreToolUse(payload, {
        cwd,
        projectDir: process.env["CLAUDE_PROJECT_DIR"],
        loadRootPaths: (root) => {
          const configPath = path.join(root, "kolid.json");
          const state = loadProtectedPaths(configPath);
          if (state.brokenConfig !== undefined) broken.set(configPath, state.brokenConfig);
          return state.paths;
        },
      });
    } catch (err) {
      process.stderr.write(`kolid hook pre-tool: ${err instanceof Error ? err.message : String(err)}\n`);
      return 2;
    }
    if (!decision.allow) {
      process.stderr.write(`kolid hook pre-tool: ${decision.reason ?? "blocked"}\n`);
      return decision.exitCode;
    }
    if (broken.size === 0) return decision.exitCode;
    // Any one broken config may be repaired even while others stay broken; otherwise two can deadlock.
    for (const [configPath, message] of broken) {
      if (targetsOnlyFile(payload, configPath, { cwd })) {
        process.stderr.write(`kolid hook pre-tool: warning: ${message} Allowing this repair of kolid.json only.\n`);
        return 0;
      }
    }
    const [message] = broken.values();
    process.stderr.write(
      `kolid hook pre-tool: ${message} Fix kolid.json first; only edits to kolid.json are allowed until it parses.\n`,
    );
    return 2;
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
    // Config, baseline and audited files are project-wide, wherever the session has `cd`ed to.
    const effectiveCwd = stopRoot(typeof payload.cwd === "string" ? payload.cwd : cwd);
    const [{ evaluateStopHook, fileRetryState }, { runCheckCommand }] = await Promise.all([
      import("@kolid/harness"),
      import("./check.js"),
    ]);
    const cacheHome = process.env["XDG_CACHE_HOME"]?.trim() || path.join(os.homedir(), ".cache");
    let maxRetries: number | undefined;
    try {
      maxRetries = readKolidConfig(effectiveCwd)?.hooks?.stopMaxRetries;
    } catch {
      // The gate below reports the broken config; until then the default bounds the retries.
    }
    try {
      const decision = await evaluateStopHook(payload, {
        maxRetries,
        retries: fileRetryState(path.join(cacheHome, "kolid", "stop-retries"), payload.session_id),
        runCheck: async () => {
          const cfg = readKolidConfig(effectiveCwd)?.sarif;
          // sarif.tools run only behind the plugin trust gate inside runCheckCommand.
          const outcome = await runCheckCommand({
            cwd: effectiveCwd,
            baselinePath: cfg?.baselinePath ?? ".kolid/baseline.sarif",
            failOnSeverity: cfg?.failOnSeverity,
            ratchet: true,
          });
          return {
            passed: outcome.exitCode === 0,
            blockingCount: outcome.blockingCount,
            shrunkCount: outcome.shrunkCount,
            details: outcome.stderr.trim().length > 0 ? outcome.stderr.trim().split("\n") : [],
          };
        },
      });
      if (decision.stderr.length > 0) process.stderr.write(decision.stderr);
      return decision.exitCode;
    } catch (err) {
      process.stderr.write(`kolid hook stop: ${err instanceof Error ? err.message : String(err)}\n`);
      return 2;
    }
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
