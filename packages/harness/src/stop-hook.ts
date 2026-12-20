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
  details: string[];
}

export interface StopHookDecision {
  exitCode: 0 | 2;
  stderr: string;
  skippedDueToLoopGuard: boolean;
}

export interface EvaluateStopHookOptions {
  maxRetries?: number | undefined;
  runCheck: () => Promise<StopGateCheckResult>;
}

/**
 * Evaluate the Stop lifecycle hook with an anti-infinite-loop guard.
 * - If `stop_hook_active` is true AND retry_count >= maxRetries -> fail-open (exit 0)
 * - Otherwise run fast SARIF ratchet gate:
 *   - Pass -> exit 0
 *   - Block -> exit 2 with actionable remediation on stderr
 */
export async function evaluateStopHook(
  input: StopHookInput,
  options: EvaluateStopHookOptions,
): Promise<StopHookDecision> {
  const maxRetries = options.maxRetries ?? 2;
  const retryCount = input.retry_count ?? (input.stop_hook_active === true ? 1 : 0);

  if (input.stop_hook_active === true && retryCount >= maxRetries) {
    return {
      exitCode: 0,
      stderr: `[kolid-stop] Loop guard reached (${retryCount}/${maxRetries}); allowing stop to prevent infinite retry loop.\n`,
      skippedDueToLoopGuard: true,
    };
  }

  const result = await options.runCheck();

  if (result.passed) {
    const shrunkNote =
      result.shrunkCount > 0
        ? ` (ratchet shrunk baseline by ${result.shrunkCount} resolved finding(s))`
        : "";
    return {
      exitCode: 0,
      stderr: `[kolid-stop] SARIF ratchet passed${shrunkNote}.\n`,
      skippedDueToLoopGuard: false,
    };
  }

  const lines = [
    `[kolid-stop] BLOCKED: ${result.blockingCount} new SARIF violation(s) detected.`,
    ...result.details.slice(0, 10).map((d) => `  - ${d}`),
    `[kolid-stop] Fix the new violations above. Do NOT edit .kolid/baseline.sarif to bypass this gate.`,
  ];

  return {
    exitCode: 2,
    stderr: lines.join("\n") + "\n",
    skippedDueToLoopGuard: false,
  };
}
