import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface StopHookInput {
  stop_hook_active?: boolean | undefined;
  retry_count?: number | undefined;
  session_id?: string | undefined;
  cwd?: string | undefined;
}

export interface StopGateCheckResult {
  passed: boolean;
  blockingCount: number;
  shrunkCount: number;
  /** Why the work is not proven by a test run; blocks on its own. */
  unproven?: string | undefined;
  note?: string | undefined;
  details: string[];
}

export interface StopHookDecision {
  exitCode: 0 | 2;
  stderr: string;
  skippedDueToLoopGuard: boolean;
}

/** How often this stop chain has been blocked; the host does not tell the hook. */
export interface StopRetryState {
  /** `undefined` when no count can be kept. */
  read(): number | undefined;
  /** Throws when the count cannot be kept. */
  write(count: number): void;
  clear(): void;
}

/** One small file per session under `dir`. */
export function fileRetryState(dir: string, sessionId: string | undefined): StopRetryState {
  const file = sessionId ? join(dir, `s-${encodeURIComponent(sessionId)}`) : undefined;
  return {
    read() {
      if (file === undefined) return undefined;
      try {
        const count = Number(readFileSync(file, "utf8"));
        return Number.isInteger(count) ? count : undefined;
      } catch (err) {
        return (err as NodeJS.ErrnoException).code === "ENOENT" ? 0 : undefined;
      }
    },
    write(count) {
      if (file === undefined) throw new Error("no session_id");
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, String(count));
    },
    clear() {
      if (file !== undefined) rmSync(file, { force: true });
    },
  };
}

export interface EvaluateStopHookOptions {
  maxRetries?: number | undefined;
  retries?: StopRetryState | undefined;
  runCheck: () => Promise<StopGateCheckResult>;
}

/**
 * Evaluate the Stop lifecycle hook with an anti-infinite-loop guard.
 * - If `stop_hook_active` is true AND the chain was blocked maxRetries times -> fail-open (exit 0).
 *   The count comes from `retry_count`, else from `retries`; a count that cannot be kept fails open.
 * - Otherwise run fast SARIF ratchet gate:
 *   - Pass -> exit 0
 *   - Block -> exit 2 with actionable remediation on stderr
 */
export async function evaluateStopHook(
  input: StopHookInput,
  options: EvaluateStopHookOptions,
): Promise<StopHookDecision> {
  const maxRetries = options.maxRetries ?? 2;
  const active = input.stop_hook_active === true;
  const { retries } = options;
  // A stop that no hook blocked yet starts a new chain.
  const retryCount = input.retry_count ??
    (!active ? 0 : retries === undefined ? 1 : (retries.read() ?? maxRetries));
  const giveUp = (why: string): StopHookDecision => ({
    exitCode: 0,
    stderr: `[kolid-stop] ${why}; allowing stop to prevent infinite retry loop.\n`,
    skippedDueToLoopGuard: true,
  });

  if (active && retryCount >= maxRetries) return giveUp(`Loop guard reached (${retryCount}/${maxRetries})`);

  /** False when this block cannot be counted, so blocking again could loop forever. */
  const count = (): boolean => {
    try {
      retries?.write(retryCount + 1);
      return true;
    } catch {
      return !active;
    }
  };

  let result: StopGateCheckResult;
  try {
    result = await options.runCheck();
  } catch (err) {
    if (count()) throw err;
    return giveUp(`Stop gate failed (${err instanceof Error ? err.message : String(err)}) and cannot count retries`);
  }

  if (result.passed) {
    retries?.clear();
    const shrunkNote =
      result.shrunkCount > 0
        ? ` (ratchet shrunk baseline by ${result.shrunkCount} resolved finding(s))`
        : "";
    return {
      exitCode: 0,
      stderr: `[kolid-stop] SARIF ratchet passed${shrunkNote}.${result.note === undefined ? "" : ` Note: ${result.note}.`}\n`,
      skippedDueToLoopGuard: false,
    };
  }

  if (!count()) return giveUp(`${result.blockingCount} new violation(s) and cannot count retries`);

  const lines: string[] = [];
  if (result.blockingCount > 0 || result.unproven === undefined) {
    lines.push(
      `[kolid-stop] BLOCKED: ${result.blockingCount} new SARIF violation(s) detected.`,
      ...result.details.slice(0, 10).map((d) => `  - ${d}`),
      `[kolid-stop] Fix the new violations above. Do NOT edit .kolid/baseline.sarif to bypass this gate.`,
    );
  }
  if (result.unproven !== undefined) {
    lines.push(`[kolid-stop] BLOCKED: ${result.unproven}. Run "kolid verify" and fix what fails.`);
  }

  return {
    exitCode: 2,
    stderr: lines.join("\n") + "\n",
    skippedDueToLoopGuard: false,
  };
}
