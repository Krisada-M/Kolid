/**
 * omp status line and code-style gate for Kolid: `● kolid ──────── 100% · SYNCED · STRICT`.
 * Loaded by omp without a build step, so it imports only `node:*` and types the omp API structurally.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

const STATUS_KEY = "kolid";
const DEBOUNCE_MS = 400;
const TIMEOUT_MS = 2000;
const FRAME_MS = 110;
// Ticks a pulse spins before it may lock in: with the lock-in frame, about 660 ms on screen.
const PULSE_FRAMES = 5;
// `/kolid-pulse` spins longer, about 1.2 s in total.
const DEMO_FRAMES = 10;
// The coverage report lists files, so it can outgrow the 1 MB default on large repositories.
const MAX_REPORT_BYTES = 16 * 1024 * 1024;
const MAX_GUIDE_BYTES = 32 * 1024;
const MAX_BOUNCES = 2;
const MAX_LISTED = 20;
// Matched against lowercased tool names.
const EDIT_TOOLS = new Set(["edit", "write", "multiedit", "apply_patch", "ast_edit"]);
const COMMAND_TOOLS = new Set(["bash", "eval", "task"]);
const MODES = ["strict", "warn", "off"] as const;

export type StyleMode = (typeof MODES)[number];
export type StyleFindings = { count: number; lines: string[] };

type Token = "accent" | "success" | "warning" | "error" | "dim" | "muted" | "text";
type Theme = { fg(color: Token, text: string): string; getColorMode?(): string; getSymbolPreset?(): string };

export type StatusView = {
  report: unknown;
  errors: number;
  mode: StyleMode;
  /** Set only while kolid is running. */
  frame?: number | undefined;
  checking?: boolean;
  /** The last frame of a pulse, after kolid has finished. */
  locked?: boolean | undefined;
  /** A tool call or `/kolid-pulse` drives this pulse: it shows the Micro-Arc. */
  arc?: boolean | undefined;
};

type StatusReport = {
  indexed?: boolean;
  coverage?: { supportedCoveragePct?: number; totalIndexedFiles?: number };
  worktreeSync?: { state?: string; dirtyCount?: number };
};

// [truecolor RGB, theme token used on 256-color terminals]
const COLORS = {
  gold: ["255;206;86", "warning"],
  cyan: ["34;211;238", "accent"],
  emerald: ["64;232;168", "success"],
  violet: ["139;92;246", "accent"],
  crimson: ["220;38;38", "error"],
  amber: ["245;158;11", "warning"],
  mono: [undefined, "text"],
  white: ["255;250;235", "text"],
  muted: [undefined, "muted"],
  dim: [undefined, "dim"],
} as const;
const ACCENTS: readonly string[] = ["gold", "cyan", "emerald", "violet", "crimson", "mono"];

const RAIL_CELLS = 8;
// The comet swings end to end and back once per this many frames.
const SWING_FRAMES = 12;
// Braille dot bits by [column][row]; one cell is a 2×4 dot grid.
const DOT_BITS = [[0x01, 0x02, 0x04, 0x40], [0x08, 0x10, 0x20, 0x80]] as const;

/** A two-dot-thick sine wave across five Braille cells. */
function waveGlyphs(frame: number): string[] {
  const cells = [0x2800, 0x2800, 0x2800, 0x2800, 0x2800];
  for (let x = 0; x < cells.length * 2; x++) {
    const y = Math.round(1.5 + Math.sin(x * 0.72 - frame * 0.94) * 1.45);
    cells[x >> 1]! |= DOT_BITS[x & 1]![y]! | (DOT_BITS[x & 1]![y + 1] ?? 0);
  }
  return cells.map((cell) => String.fromCharCode(cell));
}

/** Two arcs orbiting a blinking core on the 6×4 dot grid of three Braille cells. */
function orbGlyphs(frame: number, core: boolean): string[] {
  const cells = [0x2800, 0x2800, 0x2800];
  const plot = (x: number, y: number): void => {
    cells[x >> 1]! |= DOT_BITS[x & 1]![y]!;
  };
  for (let arc = 0; arc < 2; arc++) {
    for (let dot = 0; dot < 5; dot++) {
      const angle = (frame * Math.PI) / 6 + arc * Math.PI + dot * 0.28;
      plot(Math.round(2.5 + 2.2 * Math.cos(angle)), Math.round(1.5 + 1.35 * Math.sin(angle)));
    }
  }
  if (core) plot(3, 2);
  return cells.map((cell) => String.fromCharCode(cell));
}

export function formatKolidStatus(view: StatusView, theme: Theme): string {
  const noColor = Boolean(process.env["NO_COLOR"]);
  const ascii = noColor || theme.getSymbolPreset?.() === "ascii";
  const truecolor = !noColor && theme.getColorMode?.() === "truecolor";
  const blend = (rgb: string, amount: number, toward: string): string => {
    if (amount === 0) return rgb;
    const to = toward.split(";").map(Number);
    return rgb.split(";").map((part, i) => Math.round(Number(part) + (to[i]! - Number(part)) * amount)).join(";");
  };
  // `amount` moves a truecolor value toward another one; 256-color terminals keep the theme token.
  const paint = (color: keyof typeof COLORS, text: string, amount = 0, toward = "255;255;255"): string => {
    if (noColor) return text;
    const [rgb, token] = COLORS[color];
    return rgb !== undefined && truecolor
      ? `\x1b[38;2;${blend(rgb, amount, toward)}m${text}\x1b[39m`
      : theme.fg(token, text);
  };
  const badge = (color: keyof typeof COLORS, text: string): string => {
    const rgb = COLORS[color][0];
    const body = paint(color, ` ${text} `);
    return rgb !== undefined && truecolor ? `\x1b[48;2;${blend(rgb, 0.82, "0;0;0")}m${body}\x1b[49m` : body;
  };
  const name = process.env["KOLID_ACCENT"] ?? "";
  const accent = (ACCENTS.includes(name) ? name : "gold") as keyof typeof COLORS;
  const sep = ascii ? "-" : "·";
  const { indexed, coverage, worktreeSync } = (
    typeof view.report === "object" && view.report !== null ? view.report : {}
  ) as StatusReport;
  const mode = view.mode.toUpperCase();
  const heavy = ascii ? "=" : "━";
  const light = ascii ? "-" : "─";
  const brand = noColor ? "kolid" : `\x1b[1m${theme.fg("text", "kolid")}\x1b[22m`;
  const row = (icon: string, rail: string, color: keyof typeof COLORS, parts: string[], suffix?: string): string => {
    const label = parts.map((part) => paint(color, part)).join(` ${paint("muted", sep)} `);
    return `${paint(color, icon)} ${brand} ${rail} ${label}${suffix ? ` ${paint("muted", `${sep} ${suffix}`)}` : ""}`;
  };

  // One animation per busy state. ASCII terminals get the comet for all of them: the rest need color or Braille.
  const { frame } = view;
  if (frame !== undefined) {
    const spark = accent === "mono" ? "mono" : "white";
    const suffix = paint("muted", `${sep} ${mode}`);
    if (view.locked) return row(ascii ? "*" : "✦", paint(spark, heavy.repeat(RAIL_CELLS)), accent, ["LOCK-IN"], mode);
    // Nothing known about this repository yet: wave.
    if (!ascii && !view.arc && view.report === undefined) {
      const wave = waveGlyphs(frame)
        .map((glyph, i) => paint(accent === "mono" ? "mono" : "cyan", glyph, i / 4, COLORS[accent][0]))
        .join("");
      return `${wave} ${brand} ${paint(accent, "SCANNING GRAPH")} ${suffix}`;
    }
    // Micro-Arc and badge: a tool pulse, or a re-check while the last check's errors stand.
    if (!ascii && (view.arc || (view.checking && view.errors > 0))) {
      const core = frame % 6 < 3;
      const orb = orbGlyphs(frame, core).map((glyph, i) => paint(i === 1 && core ? spark : accent, glyph)).join("");
      const label = view.errors > 0 ? `RECHECKING ${view.errors} ERR` : "CHECKING…";
      return `${orb} ${brand} ${badge(accent, label)} ${suffix}`;
    }
    // Style check: a highlight sweeping across the label.
    if (!ascii && view.checking) {
      const label = [..."❖ kolid · CHECKING STYLE"];
      const beam = (frame * 3) % (label.length + 6);
      const text = label.map((char, i) => {
        const glow = Math.max(0, 1 - Math.abs(i - beam) / 4.2);
        const lit = paint(!truecolor && glow > 0.5 ? spark : accent, char, glow);
        return i < 7 ? `\x1b[1m${lit}\x1b[22m` : lit;
      }).join("");
      return `${text}  ${badge(accent === "mono" ? "mono" : "emerald", mode)}`;
    }
    // Index sync alone: comet.
    const head = (Math.sin(((frame % SWING_FRAMES) * 2 * Math.PI) / SWING_FRAMES) * 0.5 + 0.5) * (RAIL_CELLS - 1);
    const rail = Array.from({ length: RAIL_CELLS }, (_, cell) => {
      const distance = Math.abs(cell - head);
      if (distance < 0.55) return paint(spark, heavy);
      if (distance < 1.5) return paint(accent, heavy);
      if (distance < 2.6) return paint(accent, light, 0.35, "0;0;0");
      return paint("dim", light);
    }).join("");
    const files = coverage?.totalIndexedFiles;
    const parts = view.checking ? ["CHECKING STYLE"] : ["SYNCING", ...(files === undefined ? [] : [`${files}f`])];
    return row(ascii ? "+" : "◈", rail, accent, parts, mode);
  }

  const pct = coverage?.supportedCoveragePct;
  const state = worktreeSync?.state;
  const rest = (icon: string, color: keyof typeof COLORS, parts: string[], suffix?: string): string =>
    row(icon, paint(color, light.repeat(RAIL_CELLS)), color, parts, suffix);
  if (indexed !== false && pct !== undefined && (state === "in-sync" || state === "drift-detected")) {
    if (view.errors > 0) return rest(ascii ? "!" : "✕", "crimson", [`${pct}%`, `STYLE ${view.errors} ERR`]);
    if (state === "in-sync") return rest(ascii ? "*" : "●", "emerald", [`${pct}%`, "SYNCED"], mode);
    const drift = `${ascii ? "d" : "Δ"}${worktreeSync?.dirtyCount} DRIFT`;
    return rest(ascii ? "!" : "◐", "amber", [`${pct}%`, drift], mode);
  }
  return rest(ascii ? "-" : "○", "dim", [indexed === false ? "OFF" : "IDLE"]);
}

/** Reads `kolid style check` output, files named in `touched` first; `null` means the check did not run to a verdict. */
export function parseStyleCheck(code: number, stdout: string, stderr: string, touched = ""): StyleFindings | null {
  if (code === 0) return { count: 0, lines: [] };
  // Exit 1 also covers crashes; only a ratchet summary marks real findings.
  const summary = /^\[kolid check\] .*\bblocking=(\d+)/m.exec(stdout);
  if (code !== 1 || summary === null) return null;
  const own: string[] = [];
  const others: string[] = [];
  for (const [, rule, file, line] of stderr.matchAll(/^NEW \[\w+\] kolid-style\/(\S+) at (.+?)(?::(\d+))? \([^)\s]+\): /gm)) {
    (touched.includes(file!) ? own : others).push(`${file}${line === undefined ? "" : `:${line}`} ${rule}`);
  }
  return { count: Number(summary[1]), lines: [...own, ...others] };
}

function defaultMode(cwd: string): StyleMode {
  if (existsSync(join(cwd, ".kolid", "style.md"))) return "strict";
  try {
    const config = JSON.parse(readFileSync(join(cwd, "kolid.json"), "utf8")) as { style?: unknown } | null;
    return config?.style === undefined ? "off" : "strict";
  } catch {
    return "off";
  }
}

/** Shared with the Antigravity adapter (`integrations/agy/scripts/adapter.mjs`). */
function globalStylePath(): string {
  const configHome = process.env["XDG_CONFIG_HOME"]?.trim();
  if (configHome && isAbsolute(configHome)) return join(configHome, "kolid", "style.json");
  const envHome = process.env["HOME"]?.trim();
  const home = envHome && isAbsolute(envHome) ? envHome : homedir();
  return join(home, ".config", "kolid", "style.json");
}

function readGlobalStyleMode(): StyleMode | undefined {
  const path = globalStylePath();
  try {
    const dir = lstatSync(dirname(path), { throwIfNoEntry: false });
    if (dir !== undefined && !dir.isDirectory()) return undefined;
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return undefined;
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    const mode = (parsed as { mode?: unknown }).mode;
    return MODES.find((candidate) => candidate === mode);
  } catch {
    return undefined;
  }
}

function writeGlobalStyleMode(mode: StyleMode): { ok: true } | { ok: false; error: string } {
  const path = globalStylePath();
  const dir = dirname(path);
  let tmpPath: string | undefined;
  try {
    const dirStat = lstatSync(dir, { throwIfNoEntry: false });
    if (dirStat !== undefined && !dirStat.isDirectory()) return { ok: false, error: `Refusing to write through non-directory: ${dir}` };
    const fileStat = lstatSync(path, { throwIfNoEntry: false });
    if (fileStat !== undefined && !fileStat.isFile()) return { ok: false, error: `Refusing to overwrite non-regular file: ${path}` };

    let existing: Record<string, unknown> = {};
    if (fileStat !== undefined) {
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return { ok: false, error: `Expected JSON object in ${path}` };
      }
      existing = parsed as Record<string, unknown>;
    }

    mkdirSync(dir, { recursive: true });
    tmpPath = join(dir, `.style.json.kolid-tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
    writeFileSync(tmpPath, `${JSON.stringify({ ...existing, mode }, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
      ...(fileStat !== undefined ? { mode: fileStat.mode & 0o777 } : {}),
    });
    renameSync(tmpPath, path);
    return { ok: true };
  } catch (error) {
    if (tmpPath !== undefined) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Preserve the original error.
      }
    }
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

type ExtensionContext = {
  cwd: string;
  hasUI: boolean;
  agent?: { kind: string };
  isIdle(): boolean;
  ui: {
    theme: Theme;
    setStatus(key: string, text: string | undefined): void;
    notify(message: string, type?: "info" | "warning" | "error"): void;
  };
  setTimeout(fn: () => unknown, ms: number): unknown;
  setInterval(fn: () => void, ms: number): unknown;
  clearTimer(timer: unknown): void;
};

type Content = { type: string; text?: string };
type ExtensionEvent = {
  toolName?: string;
  toolCallId?: string;
  input?: { path?: unknown };
  isError?: boolean;
  content?: Content[];
  systemPrompt?: string[];
};

type ExtensionAPI = {
  on(event: string, handler: (event: ExtensionEvent, ctx: ExtensionContext) => unknown): void;
  registerCommand(name: string, command: {
    description: string;
    getArgumentCompletions?(prefix: string): { value: string; label: string }[] | null;
    handler(args: string, ctx: ExtensionContext): void;
  }): void;
};

/** One debounced `kolid` run, shared by every event that asked for it. */
type Batch = { touched: string; waiters: ((findings: StyleFindings | null) => void)[] };
type Exit = { code: number; stdout: string; stderr: string };

export default function kolidExtension(pi: ExtensionAPI): void {
  let debounce: unknown;
  let pulse:
    | { timer: unknown; frame: number; until: number; mode: StyleMode; locked: boolean; arc: boolean }
    | undefined;
  /** A finished check, held back until the pulse on screen ends. */
  let pendingIdleState: { report: unknown; errors: number } | undefined;
  /** Edit and command calls that have started and not ended. */
  const inFlight = new Set<string>();
  let next: Batch | undefined;
  let active: { batch: Batch; controller: AbortController } | undefined;
  // Refreshed by every hook, so timers never publish through a replaced context.
  let lastCtx: ExtensionContext | undefined;
  let report: unknown;
  let errors = 0;
  let bounces = 0;
  let closed = false;
  let guide: { path: string; mtimeMs: number; text: string } | undefined;
  const reported = new WeakSet<StyleFindings>();

  const modeOf = ({ cwd }: ExtensionContext): StyleMode => readGlobalStyleMode() ?? defaultMode(cwd);

  function readGuide(ctx: ExtensionContext): string | undefined {
    try {
      const directory = join(ctx.cwd, ".kolid");
      const path = join(directory, "style.md");
      // A repository must not be able to point the system prompt at a file outside itself.
      if (!lstatSync(directory).isDirectory()) return undefined;
      const info = lstatSync(path);
      if (!info.isFile()) return undefined;
      if (guide?.path !== path || guide.mtimeMs !== info.mtimeMs) {
        const oversized = info.size > MAX_GUIDE_BYTES;
        guide = { path, mtimeMs: info.mtimeMs, text: oversized ? "" : readFileSync(path, "utf8") };
        if (oversized) ctx.ui.notify("Kolid: .kolid/style.md is over 32 KB, so the agent does not receive it", "warning");
      }
      return guide.text;
    } catch {
      return undefined;
    }
  }

  const newestReport = (): StatusReport | undefined =>
    (pendingIdleState ? pendingIdleState.report : report) as StatusReport | undefined;

  function publish(): void {
    const ctx = lastCtx;
    if (!ctx?.hasUI) return;
    try {
      const mode = pulse?.mode ?? modeOf(ctx);
      const checking = pulse !== undefined && mode !== "off";
      const view = { report, errors, mode, checking, frame: pulse?.frame, locked: pulse?.locked, arc: pulse?.arc };
      ctx.ui.setStatus(STATUS_KEY, formatKolidStatus(view, ctx.ui.theme));
    } catch {
      // The status line is cosmetic; a theme that is not ready must not surface.
    }
  }

  function stopPulse(): void {
    if (pulse !== undefined) lastCtx?.clearTimer(pulse.timer);
    pulse = undefined;
  }

  function applyPending(): void {
    if (pendingIdleState) ({ report, errors } = pendingIdleState);
    pendingIdleState = undefined;
  }

  function settle(): void {
    stopPulse();
    applyPending();
    publish();
  }

  function tick(): void {
    if (!pulse) return;
    // `/compact` detaches omp's listeners before it aborts, so a tool's end event can be lost.
    if (inFlight.size > 0 && lastCtx!.isIdle()) {
      inFlight.clear();
      void request(lastCtx!);
    }
    const busy = inFlight.size > 0 || debounce !== undefined || active !== undefined;
    if (pulse.locked && !busy) return settle();
    pulse.frame++;
    pulse.locked = !busy && pulse.frame >= pulse.until;
    // A long command must not hide a check that has already finished.
    if (inFlight.size > 0 && pulse.frame >= pulse.until) applyPending();
    publish();
  }

  /** Starts the animation, or keeps the running one going for at least `frames` more. Nothing awaits it. */
  function startPulse(arc = false, frames = PULSE_FRAMES): void {
    const ctx = lastCtx;
    if (closed || !ctx?.hasUI) return;
    const mode = modeOf(ctx);
    if (pulse) {
      pulse.mode = mode;
      pulse.locked = false;
      pulse.arc ||= arc;
      pulse.until = Math.max(pulse.until, pulse.frame + frames);
    } else {
      pulse = { frame: 0, until: frames, locked: false, arc, mode, timer: ctx.setInterval(tick, FRAME_MS) };
    }
    publish();
  }

  function cancel(): void {
    if (debounce !== undefined) lastCtx?.clearTimer(debounce);
    debounce = undefined;
    stopPulse();
    pendingIdleState = undefined;
    inFlight.clear();
    active?.controller.abort();
    for (const waiter of [...(active?.batch.waiters ?? []), ...(next?.waiters ?? [])]) waiter(null);
    active = next = undefined;
  }

  function track(ctx: ExtensionContext): void {
    // Another repository: its predecessor's status, shown or still in flight, must not stand in for it.
    const moved = lastCtx !== undefined && lastCtx.cwd !== ctx.cwd;
    if (moved) {
      cancel();
      report = undefined;
      errors = 0;
      if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
    }
    lastCtx = ctx;
    // `/move` changes the directory without an event of its own.
    if (moved && ctx.hasUI) void request(ctx);
  }

  function kolid(args: string[], cwd: string, signal: AbortSignal): Promise<Exit | null> {
    return new Promise((resolve) => {
      try {
        execFile("kolid", args, { cwd, signal, timeout: TIMEOUT_MS, maxBuffer: MAX_REPORT_BYTES }, (error, stdout, stderr) => {
          // A numeric code is kolid's own exit status; anything else means it never finished.
          const code = error === null ? 0 : error.code;
          resolve(typeof code === "number" && !error?.killed ? { code, stdout, stderr } : null);
        });
      } catch {
        resolve(null);
      }
    });
  }

  async function run(): Promise<void> {
    const ctx = lastCtx!;
    const batch = next!;
    next = undefined;
    const controller = new AbortController();
    active = { batch, controller };
    const mode = modeOf(ctx);
    const checking = mode !== "off";

    if (newestReport()?.indexed !== false) {
      // A pulse started by the tool call keeps its own minimum; restarting it would only delay the result.
      if (pulse) pulse.mode = mode;
      else startPulse();
    }
    const [status, style] = await Promise.all([
      ctx.hasUI ? kolid(["status", "--coverage", "--json"], ctx.cwd, controller.signal) : null,
      // Never `--ratchet`: it would drop baseline entries for code an undo can bring back.
      checking ? kolid(["style", "check"], ctx.cwd, controller.signal) : null,
    ]);
    if (controller.signal.aborted) return;
    active = undefined;

    let fresh: unknown;
    if (status?.code === 0) {
      try {
        fresh = JSON.parse(status.stdout);
      } catch {
        // Unparsable output reads as IDLE.
      }
    }
    const findings = style === null ? null : parseStyleCheck(style.code, style.stdout, style.stderr, batch.touched);
    // A check without a verdict must read as IDLE, not as clean.
    if (checking && findings === null && (fresh as StatusReport | undefined)?.indexed !== false) fresh = undefined;
    pendingIdleState = { report: fresh, errors: findings?.count ?? 0 };
    if (!pulse) settle();
    for (const waiter of batch.waiters) waiter(findings);
    if (next) arm(lastCtx!);
  }

  function arm(ctx: ExtensionContext): void {
    if (debounce !== undefined) ctx.clearTimer(debounce);
    debounce = ctx.setTimeout(() => {
      debounce = undefined;
      return run();
    }, DEBOUNCE_MS);
  }

  function request(ctx: ExtensionContext, touched = ""): Promise<StyleFindings | null> {
    // omp aborts running tools after session_shutdown, and their results still arrive here.
    if (closed) return Promise.resolve(null);
    track(ctx);
    const batch = (next ??= { touched: "", waiters: [] });
    batch.touched += touched;
    const done = new Promise<StyleFindings | null>((resolve) => batch.waiters.push(resolve));
    // Runs never overlap: a request made during one is served by the next.
    if (!active) arm(ctx);
    return done;
  }

  const on: ExtensionAPI["on"] = (name, handler) =>
    pi.on(name, (event, ctx) => {
      track(ctx);
      return handler(event, ctx);
    });
  const toolName = (event: ExtensionEvent): string => event.toolName?.toLowerCase() ?? "";

  // omp emits session_switch / session_branch instead of session_start on /new, /resume and /fork.
  // agent_end catches edits made by background jobs that finished after their tool call returned.
  for (const event of ["session_start", "session_switch", "session_branch", "agent_end"]) {
    on(event, (_event, ctx) => {
      // No tool outlives these; an end event lost to an abort must not leave the pulse spinning.
      inFlight.clear();
      if (ctx.hasUI) void request(ctx);
    });
  }
  on("tool_execution_start", (event, ctx) => {
    const name = toolName(event);
    if (closed || !ctx.hasUI || newestReport()?.indexed === false) return;
    if (!EDIT_TOOLS.has(name) && !COMMAND_TOOLS.has(name)) return;
    inFlight.add(event.toolCallId ?? name);
    startPulse(true);
  });
  on("tool_execution_end", (event, ctx) => {
    const name = toolName(event);
    inFlight.delete(event.toolCallId ?? name);
    if (ctx.hasUI && COMMAND_TOOLS.has(name)) void request(ctx);
  });
  on("session_shutdown", () => {
    closed = true;
    cancel();
  });

  on("before_agent_start", (event, ctx) => {
    bounces = 0;
    if (modeOf(ctx) === "off" || !Array.isArray(event.systemPrompt)) return undefined;
    const text = readGuide(ctx);
    if (!text) return undefined;
    const entry = `KOLID CODE STYLE (.kolid/style.md): follow these rules when writing code.\n\n${text}`;
    return event.systemPrompt.includes(entry) ? undefined : { systemPrompt: [...event.systemPrompt, entry] };
  });

  on("tool_result", async (event, ctx) => {
    if (event.isError || !EDIT_TOOLS.has(toolName(event))) return undefined;
    const mode = modeOf(ctx);
    const strict = mode === "strict";
    // Without a status line there is nothing for warn or off to update.
    if (!strict && !ctx.hasUI) return undefined;
    // `edit` and `ast_edit` name their files inside the payload rather than in `path`.
    const path = event.input?.path;
    const done = request(ctx, typeof path === "string" ? path : JSON.stringify(event.input ?? ""));
    if (!strict) return undefined;
    const findings = await done;
    // Parallel edits share one run, so only the first of them reports it.
    if (!findings?.count || reported.has(findings) || bounces >= MAX_BOUNCES) return undefined;
    reported.add(findings);
    bounces++;
    const listed = findings.lines.slice(0, MAX_LISTED);
    const rest = findings.count - listed.length;
    const text = `[kolid-style] ${findings.count} violation(s): ${listed.join("; ")}` +
      `${rest > 0 ? ` (+${rest} more, run \`kolid style check\`)` : ""}. Fix them before continuing.`;
    return { content: [...(event.content ?? []), { type: "text", text }] };
  });

  pi.registerCommand("kolid-pulse", {
    description: "Play one Kolid status line animation, then show the live state",
    handler: (_args, ctx) => {
      track(ctx);
      startPulse(true, DEMO_FRAMES);
    },
  });

  pi.registerCommand("kolid-style", {
    description: `Kolid style gate: ${MODES.join("|")}`,
    getArgumentCompletions: (prefix) => {
      const values = MODES.filter((mode) => mode.startsWith(prefix.trim()));
      return values.length ? values.map((value) => ({ value, label: value })) : null;
    },
    handler: (args, ctx) => {
      const value = args.trim().toLowerCase();
      const mode = MODES.find((candidate) => candidate === value);
      track(ctx);
      if (mode) {
        const saved = writeGlobalStyleMode(mode);
        if (!saved.ok) {
          ctx.ui.notify(`Kolid style: ${saved.error}`, "error");
          return;
        }
        if (ctx.hasUI) void request(ctx);
      } else if (value) ctx.ui.notify(`Usage: /kolid-style [${MODES.join("|")}]`, "warning");
      ctx.ui.notify(`Kolid style: ${modeOf(ctx)}`, "info");
    },
  });
}
