/**
 * omp status line and code-style gate for Kolid: `● kolid ──────── 100% · SYNCED · STRICT`.
 * Loaded by omp without a build step, so it imports only `node:*` and types the omp API structurally.
 */
import { execFile } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

const STATUS_KEY = "kolid";
const DEBOUNCE_MS = 400;
const TIMEOUT_MS = 2000;
const FRAME_MS = 160;
// The coverage report lists files, so it can outgrow the 1 MB default on large repositories.
const MAX_REPORT_BYTES = 16 * 1024 * 1024;
const MAX_GUIDE_BYTES = 32 * 1024;
const MAX_BOUNCES = 2;
const MAX_LISTED = 20;
const EDIT_TOOLS: Record<string, true> = { edit: true, write: true, ast_edit: true };
const COMMAND_TOOLS: Record<string, true> = { bash: true, eval: true, task: true };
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
    // Nothing known about this repository yet: wave.
    if (!ascii && view.report === undefined) {
      const wave = waveGlyphs(frame)
        .map((glyph, i) => paint(accent === "mono" ? "mono" : "cyan", glyph, i / 4, COLORS[accent][0]))
        .join("");
      return `${wave} ${brand} ${paint(accent, "SCANNING GRAPH")} ${suffix}`;
    }
    // Checking again while the last check's errors stand: orbit and badge.
    if (!ascii && view.checking && view.errors > 0) {
      const core = frame % 6 < 3;
      const orb = orbGlyphs(frame, core).map((glyph, i) => paint(i === 1 && core ? spark : accent, glyph)).join("");
      return `${orb} ${brand} ${badge(accent, `RECHECKING ${view.errors} ERR`)} ${suffix}`;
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

// omp binds this module once per session, subagents included: `/kolid-style` must reach all of them.
const overrides = new Map<string, StyleMode>();
// Isolated subagents run in a worktree whose path matches no key above.
let lastOverride: StyleMode | undefined;

type ExtensionContext = {
  cwd: string;
  hasUI: boolean;
  agent?: { kind: string };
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
  let spinner: unknown;
  let next: Batch | undefined;
  let active: { batch: Batch; controller: AbortController } | undefined;
  let latest: ExtensionContext | undefined;
  let report: unknown;
  let errors = 0;
  let bounces = 0;
  let closed = false;
  let guide: { path: string; mtimeMs: number; text: string } | undefined;
  const reported = new WeakSet<StyleFindings>();

  const modeOf = ({ cwd, agent }: ExtensionContext): StyleMode =>
    overrides.get(cwd) ?? (agent?.kind === "sub" ? lastOverride : undefined) ?? defaultMode(cwd);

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

  function publish(ctx: ExtensionContext, mode: StyleMode, frame?: number, checking = false): void {
    if (!ctx.hasUI) return;
    try {
      const view = { report, errors, mode, frame, checking };
      ctx.ui.setStatus(STATUS_KEY, formatKolidStatus(view, ctx.ui.theme));
    } catch {
      // The status line is cosmetic; a theme that is not ready must not surface.
    }
  }

  function stopSpinner(ctx: ExtensionContext): void {
    if (spinner !== undefined) ctx.clearTimer(spinner);
    spinner = undefined;
  }

  function cancel(ctx: ExtensionContext): void {
    if (debounce !== undefined) ctx.clearTimer(debounce);
    debounce = undefined;
    stopSpinner(ctx);
    active?.controller.abort();
    for (const waiter of [...(active?.batch.waiters ?? []), ...(next?.waiters ?? [])]) waiter(null);
    active = next = undefined;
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
    const ctx = latest!;
    const batch = next!;
    next = undefined;
    const controller = new AbortController();
    active = { batch, controller };
    const mode = modeOf(ctx);
    const checking = mode !== "off";

    if (ctx.hasUI && (report as StatusReport | undefined)?.indexed !== false) {
      let frame = 0;
      publish(ctx, mode, frame, checking);
      spinner = ctx.setInterval(() => publish(ctx, mode, ++frame, checking), FRAME_MS);
    }
    const [status, style] = await Promise.all([
      ctx.hasUI ? kolid(["status", "--coverage", "--json"], ctx.cwd, controller.signal) : null,
      // Never `--ratchet`: it would drop baseline entries for code an undo can bring back.
      checking ? kolid(["style", "check"], ctx.cwd, controller.signal) : null,
    ]);
    if (controller.signal.aborted) return;
    active = undefined;
    stopSpinner(ctx);

    report = undefined;
    if (status?.code === 0) {
      try {
        report = JSON.parse(status.stdout);
      } catch {
        // Unparsable output reads as IDLE.
      }
    }
    const findings = style === null ? null : parseStyleCheck(style.code, style.stdout, style.stderr, batch.touched);
    errors = findings?.count ?? 0;
    // A check without a verdict must read as IDLE, not as clean.
    if (checking && findings === null && (report as StatusReport | undefined)?.indexed !== false) report = undefined;
    publish(ctx, modeOf(ctx));
    for (const waiter of batch.waiters) waiter(findings);
    if (next) arm(latest!);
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
    // Another repository: its predecessor's status, shown or still in flight, must not stand in for it.
    if (latest !== undefined && latest.cwd !== ctx.cwd) {
      cancel(ctx);
      report = undefined;
      errors = 0;
      if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
    }
    latest = ctx;
    const batch = (next ??= { touched: "", waiters: [] });
    batch.touched += touched;
    const done = new Promise<StyleFindings | null>((resolve) => batch.waiters.push(resolve));
    // Runs never overlap: a request made during one is served by the next.
    if (!active) arm(ctx);
    return done;
  }

  // omp emits session_switch / session_branch instead of session_start on /new, /resume and /fork.
  // agent_end catches edits made by background jobs that finished after their tool call returned.
  for (const event of ["session_start", "session_switch", "session_branch", "agent_end"]) {
    pi.on(event, (_event, ctx) => {
      if (ctx.hasUI) void request(ctx);
    });
  }
  pi.on("tool_execution_end", (event, ctx) => {
    if (ctx.hasUI && COMMAND_TOOLS[event.toolName ?? ""]) void request(ctx);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    closed = true;
    cancel(ctx);
  });

  pi.on("before_agent_start", (event, ctx) => {
    bounces = 0;
    if (modeOf(ctx) === "off" || !Array.isArray(event.systemPrompt)) return undefined;
    const text = readGuide(ctx);
    if (!text) return undefined;
    const entry = `KOLID CODE STYLE (.kolid/style.md): follow these rules when writing code.\n\n${text}`;
    return event.systemPrompt.includes(entry) ? undefined : { systemPrompt: [...event.systemPrompt, entry] };
  });

  pi.on("tool_result", async (event, ctx) => {
    if (event.isError || !EDIT_TOOLS[event.toolName ?? ""]) return undefined;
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

  pi.registerCommand("kolid-style", {
    description: `Kolid style gate: ${MODES.join("|")}`,
    getArgumentCompletions: (prefix) => {
      const values = MODES.filter((mode) => mode.startsWith(prefix.trim()));
      return values.length ? values.map((value) => ({ value, label: value })) : null;
    },
    handler: (args, ctx) => {
      const value = args.trim().toLowerCase();
      const mode = MODES.find((candidate) => candidate === value);
      if (mode) {
        overrides.set(ctx.cwd, mode);
        lastOverride = mode;
        if (ctx.hasUI) void request(ctx);
      } else if (value) ctx.ui.notify(`Usage: /kolid-style [${MODES.join("|")}]`, "warning");
      ctx.ui.notify(`Kolid style: ${modeOf(ctx)}`, "info");
    },
  });
}
