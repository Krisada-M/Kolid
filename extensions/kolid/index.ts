/**
 * omp status line for Kolid: `● ❖ kolid: 100% · 123f · SYNCED`.
 * Loaded by omp without a build step, so it imports only `node:*` and types the omp API structurally.
 */
import { execFile } from "node:child_process";

const STATUS_KEY = "kolid";
const DEBOUNCE_MS = 400;
const TIMEOUT_MS = 2000;
// The coverage report lists files, so it can outgrow the 1 MB default on large repositories.
const MAX_REPORT_BYTES = 16 * 1024 * 1024;
const MUTATING_TOOLS: Record<string, true> = { edit: true, write: true, ast_edit: true, bash: true, eval: true, task: true };

type Theme = { fg(color: "accent" | "warning" | "dim" | "muted" | "text", text: string): string };

type ExtensionContext = {
  cwd: string;
  hasUI: boolean;
  ui: { theme: Theme; setStatus(key: string, text: string | undefined): void };
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimer(timer: unknown): void;
};

type ExtensionAPI = {
  on(event: string, handler: (event: { toolName?: string }, ctx: ExtensionContext) => void): void;
};

type StatusReport = {
  indexed?: boolean;
  coverage?: { supportedCoveragePct?: number; totalIndexedFiles?: number };
  worktreeSync?: { state?: string; dirtyCount?: number };
};

export function formatKolidStatus(report: unknown, theme: Theme): string {
  const { indexed, coverage, worktreeSync } = (typeof report === "object" && report !== null ? report : {}) as StatusReport;
  const pct = coverage?.supportedCoveragePct;
  let dot = theme.fg("dim", "○");
  let label = "IDLE";
  if (indexed === false) label = "OFF";
  else if (pct !== undefined && worktreeSync?.state === "in-sync") {
    dot = theme.fg("accent", "●");
    label = `${pct}% · ${coverage?.totalIndexedFiles}f · SYNCED`;
  } else if (pct !== undefined && worktreeSync?.state === "drift-detected") {
    dot = theme.fg("warning", "◐");
    label = `${pct}% · Δ${worktreeSync.dirtyCount} · DRIFT`;
  }
  return `${dot} ❖ ${theme.fg("muted", "kolid: ")}${theme.fg("text", label)}`;
}

export default function kolidStatusExtension(pi: ExtensionAPI): void {
  let timer: unknown;
  let running: AbortController | undefined;
  let stale = false;
  let latest: ExtensionContext | undefined;
  let cwd: string | undefined;

  function cancel(ctx: ExtensionContext): void {
    if (timer !== undefined) ctx.clearTimer(timer);
    timer = undefined;
    running?.abort();
    running = undefined;
    stale = false;
  }

  function publish(ctx: ExtensionContext, stdout: string | undefined): void {
    // Runs outside omp's handler dispatch, where a throw would end the whole session.
    try {
      let report: unknown;
      try {
        report = stdout === undefined ? undefined : JSON.parse(stdout);
      } catch {
        report = undefined;
      }
      ctx.ui.setStatus(STATUS_KEY, formatKolidStatus(report, ctx.ui.theme));
    } catch {
      // The status line is cosmetic; a theme that is not ready must not surface.
    }
  }

  function refresh(): void {
    const ctx = latest!;
    const controller = new AbortController();
    running = controller;
    const done = (error: unknown, stdout?: string) => {
      if (controller.signal.aborted) return;
      running = undefined;
      publish(ctx, error ? undefined : stdout);
      if (stale) {
        stale = false;
        schedule(latest!);
      }
    };
    try {
      execFile(
        "kolid",
        ["status", "--coverage", "--json"],
        { cwd: ctx.cwd, timeout: TIMEOUT_MS, maxBuffer: MAX_REPORT_BYTES, signal: controller.signal },
        done,
      );
    } catch (error) {
      done(error);
    }
  }

  function schedule(ctx: ExtensionContext): void {
    // Subagents load extensions too, but have no status line.
    if (!ctx.hasUI) return;
    // Another repository: its predecessor's status, shown or still in flight, must not stand in for it.
    if (cwd !== undefined && cwd !== ctx.cwd) {
      cancel(ctx);
      ctx.ui.setStatus(STATUS_KEY, undefined);
    }
    cwd = ctx.cwd;
    latest = ctx;
    if (running) {
      stale = true;
      return;
    }
    if (timer !== undefined) ctx.clearTimer(timer);
    timer = ctx.setTimeout(() => {
      timer = undefined;
      refresh();
    }, DEBOUNCE_MS);
  }

  // omp emits session_switch / session_branch instead of session_start on /new, /resume and /fork.
  // agent_end catches edits made by background jobs that finished after their tool call returned.
  for (const event of ["session_start", "session_switch", "session_branch", "agent_end"]) {
    pi.on(event, (_event, ctx) => schedule(ctx));
  }
  pi.on("tool_execution_end", (event, ctx) => {
    if (MUTATING_TOOLS[event.toolName ?? ""]) schedule(ctx);
  });
  pi.on("session_shutdown", (_event, ctx) => cancel(ctx));
}
