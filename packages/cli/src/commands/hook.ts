import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertNotSymlink,
  ConfigSafetyError,
  readKolidConfig,
  readSafeJsonObject,
} from "@kolid/harness/config-safety";
import type { SarifLog } from "@kolid/sarif";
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
async function stopRoot(cwd: string): Promise<string> {
  const projectDir = process.env["CLAUDE_PROJECT_DIR"];
  if (projectDir) return path.resolve(projectDir);
  // Loaded here: a static import would cost every `pre-tool` run a few milliseconds.
  const { execFileSync } = await import("node:child_process");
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

const GRAPH_TIMEOUT_MS = 300_000;

/** A separate process, so the hook itself never loads a parser. */
async function graphFindingsFromSubprocess(root: string): Promise<SarifLog[]> {
  const { execFileSync } = await import("node:child_process");
  try {
    const out = execFileSync(process.execPath, [process.argv[1] ?? "", "graph-findings"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 256 * 1024 * 1024,
      timeout: GRAPH_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    return JSON.parse(out) as SarifLog[];
  } catch (error) {
    const { signal, stderr } = error as { signal?: string | null; stderr?: string };
    const why = signal === "SIGKILL" ? `no answer in ${GRAPH_TIMEOUT_MS / 60_000} minutes` : stderr?.trim().split("\n").at(-1) || String(error);
    throw new Error(`the graph checks could not run (${why}). Run "kolid check" to see it again`);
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
      conversation_id?: string | undefined;
      loop_count?: number | undefined;
    } = {};
    // Cursor continues when stdout holds a follow-up message; the others when the exit code is 2.
    const forCursor = args.includes("--format") && args[args.indexOf("--format") + 1] === "cursor";
    try {
      const raw = fs.readFileSync(0, "utf8").trim();
      if (raw.length > 0) payload = JSON.parse(raw) as typeof payload;
    } catch {
      payload = {};
    }
    if (forCursor) {
      const loops = typeof payload.loop_count === "number" ? payload.loop_count : 0;
      payload = { ...payload, session_id: payload.conversation_id, stop_hook_active: loops > 0, retry_count: loops };
    }
    const finish = (code: number, text: string): number => {
      if (!forCursor) {
        if (text.length > 0) process.stderr.write(text);
        return code;
      }
      process.stdout.write(`${JSON.stringify(code === 2 ? { followup_message: text } : {})}\n`);
      return 0;
    };
    // Config, baseline and audited files are project-wide, wherever the session has `cd`ed to.
    const effectiveCwd = await stopRoot(typeof payload.cwd === "string" ? payload.cwd : cwd);
    const [{ evaluateStopHook, fileRetryState }, { runCheckCommand }] = await Promise.all([
      import("@kolid/harness"),
      import("./check.js"),
    ]);
    const cacheHome = process.env["XDG_CACHE_HOME"]?.trim() || path.join(os.homedir(), ".cache");
    let waive: (() => void) | undefined;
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
            graphFindings: () => graphFindingsFromSubprocess(effectiveCwd),
          });
          const { checkProof } = await import("./proof-state.js");
          const proof = await checkProof(effectiveCwd);
          waive = proof?.waive;
          return {
            passed: outcome.exitCode === 0 && proof?.missing === undefined,
            unproven: proof?.missing,
            note: [proof?.note, ...(outcome.notes.length > 0 ? [`a person should look at ${outcome.notes.slice(0, 5).join("; ")}${outcome.notes.length > 5 ? `; and ${outcome.notes.length - 5} more` : ""}`] : [])].filter((n) => n !== undefined).join(". ") || undefined,
            blockingCount: outcome.blockingCount,
            shrunkCount: outcome.shrunkCount,
            details: outcome.stderr.trim().length > 0 ? outcome.stderr.trim().split("\n") : [],
          };
        },
      });
      if (decision.skippedDueToLoopGuard) {
        // Blocking the same code again next turn would only repeat an argument already lost.
        const { checkProof } = await import("./proof-state.js");
        try {
          waive ??= (await checkProof(effectiveCwd))?.waive;
          waive?.();
        } catch {
          // A broken config was already reported by the blocks before this one.
        }
      }
      return finish(decision.exitCode, decision.stderr);
    } catch (err) {
      return finish(2, `kolid hook stop: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }

  // Deprecated: it never produced output. Still accepted so settings that wire it keep working.
  if (event === "post-tool") return 0;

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
