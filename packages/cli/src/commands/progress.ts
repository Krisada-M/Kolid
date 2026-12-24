import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { IndexProgressEvent } from "@kolid/store";
import type { ProgressMessage, ProgressThreadData } from "../progress-thread.js";

/** Width of the Braille ring in terminal cells (8 cells × 3 rows = 16 × 12 dots). */
const RING_COLS = 8;
const RING_ROWS = 3;
/** Below this width the HUD degrades to a single ASCII line. */
const HUD_MIN_COLS = 72;
const BAR_WIDTH = 24;
const ASCII_BAR_WIDTH = 20;

/** 256-color foregrounds selectable through `KOLID_ACCENT`; `mono` emits no color at all. */
const ACCENTS = {
  gold: "\x1b[38;5;220m",
  cyan: "\x1b[38;5;51m",
  emerald: "\x1b[38;5;42m",
  violet: "\x1b[38;5;141m",
  crimson: "\x1b[38;5;161m",
  mono: "",
} as const;

type KolidAccent = keyof typeof ACCENTS;

function resolveAccent(value: string | undefined): KolidAccent {
  return value !== undefined && Object.hasOwn(ACCENTS, value) ? (value as KolidAccent) : "gold";
}

// Braille dot bit for (x % 2, y % 4) inside one cell.
const DOT_BITS = [
  [0x01, 0x02, 0x04, 0x40],
  [0x08, 0x10, 0x20, 0x80],
] as const;

/**
 * One frame of the Clean Arc ring: two outer arcs rotating clockwise, one inner arc
 * counter-rotating, and a breathing core, rasterised onto an 8×3 Braille grid.
 */
function renderArcFrame(frame: number): string[] {
  const w = RING_COLS * 2;
  const h = RING_ROWS * 4;
  const cx = (w - 1) / 2;
  const cy = (h - 1) / 2;
  const cells = new Array<number>(RING_COLS * RING_ROWS).fill(0);
  const plot = (x: number, y: number): void => {
    const px = Math.round(x);
    const py = Math.round(y);
    if (px < 0 || py < 0 || px >= w || py >= h) return;
    const cell = Math.floor(py / 4) * RING_COLS + Math.floor(px / 2);
    cells[cell] = (cells[cell] ?? 0) | DOT_BITS[px % 2 as 0 | 1][py % 4 as 0 | 1 | 2 | 3];
  };
  const arc = (rx: number, ry: number, center: number, span: number): void => {
    for (let t = center - span / 2; t <= center + span / 2; t += 0.06) {
      plot(cx + rx * Math.cos(t), cy + ry * Math.sin(t));
    }
  };

  const spin = frame * 0.35;
  arc(7.4, 5.4, spin, 1.75);
  arc(7.4, 5.4, spin + Math.PI, 1.75);
  arc(4.2, 3, -spin * 1.6, 2.4);
  const core = [0.75, 1.1, 1.6, 1.1][frame % 4]!;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (Math.hypot(x - cx, y - cy) <= core) plot(x, y);
    }
  }

  const rows: string[] = [];
  for (let r = 0; r < RING_ROWS; r++) {
    rows.push(
      String.fromCharCode(...cells.slice(r * RING_COLS, (r + 1) * RING_COLS).map((bits) => 0x2800 + bits)),
    );
  }
  return rows;
}

export interface WritableTerminalLike {
  isTTY?: boolean | undefined;
  columns?: number | undefined;
  write(chunk: string): boolean;
}

export interface IndexProgressRendererOptions {
  stream?: WritableTerminalLike | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  enabled?: boolean | undefined;
  intervalMs?: number | undefined;
}

export interface IndexProgressRenderer {
  readonly active: boolean;
  update(event: IndexProgressEvent): void;
  stop(): void;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function truncateMiddle(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  if (maxLen <= 3) return text.slice(0, Math.max(0, maxLen));
  const keep = maxLen - 1;
  const left = Math.floor(keep * 0.38);
  return `${text.slice(0, left)}…${text.slice(text.length - (keep - left))}`;
}

function canAnimate(stream: WritableTerminalLike, env: NodeJS.ProcessEnv, enabled: boolean | undefined): boolean {
  const isCi = env["CI"] === "true" || env["CI"] === "1";
  return enabled !== false && stream.isTTY === true && !isCi && env["TERM"] !== "dumb";
}

/**
 * The same HUD, drawn by a thread of its own. Indexing holds the main thread for seconds at a time
 * (waiting for Git, writing the store), and a ring that stands still looks like a program that hangs.
 */
export function startIndexProgress(enabled: boolean | undefined): IndexProgressRenderer {
  const { stderr } = process;
  if (!canAnimate(stderr, process.env, enabled)) return createIndexProgressRenderer({ enabled: false });
  // The npm bundle keeps this file in a directory of chunks, below the thread's.
  const script = ["../progress-thread.js", "../../progress-thread.js"].map((p) => new URL(p, import.meta.url)).find((u) => existsSync(fileURLToPath(u)));
  if (script === undefined) return createIndexProgressRenderer({ enabled });

  const state = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(script, { workerData: { fd: stderr.fd, columns: stderr.columns, state: state.buffer as SharedArrayBuffer } satisfies ProgressThreadData });
  worker.unref();
  let stopped = false;
  // Without the picture the work still goes on.
  worker.on("error", () => (stopped = true));

  const stop = (): void => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    if (stopped) return;
    stopped = true;
    // Waits for the last frame to be cleared, so that it cannot land on the result printed next.
    Atomics.store(state, 0, 1);
    Atomics.wait(state, 0, 1, 500);
  };
  function onSignal(signal: NodeJS.Signals): void {
    stop();
    process.kill(process.pid, signal);
  }
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  const update = (event: IndexProgressEvent): void => {
    if (!stopped) worker.postMessage({ event, columns: stderr.columns } satisfies ProgressMessage);
  };
  update({ phase: "discover", completed: 0, total: 0 });
  return { active: true, update, stop };
}

/**
 * Clean Arc HUD for `kolid index`: an 8×3 Braille ring beside three lines
 * (header, progress bar, counters + active file).
 * - Accent via `KOLID_ACCENT` (gold default); commit/done switch to emerald.
 * - `NO_COLOR` or < 72 columns: one plain ASCII line, no Braille.
 * - Non-TTY, `CI`, `TERM=dumb`, or `enabled: false`: zero bytes.
 */
export function createIndexProgressRenderer(
  options: IndexProgressRendererOptions = {},
): IndexProgressRenderer {
  const stream = options.stream ?? process.stderr;
  const env = options.env ?? process.env;
  const intervalMs = options.intervalMs ?? 75;

  const noColor = env["NO_COLOR"] !== undefined && env["NO_COLOR"] !== "";
  const active = canAnimate(stream, env, options.enabled);

  if (!active) {
    return { active: false, update: () => {}, stop: () => {} };
  }

  const accent = resolveAccent(env["KOLID_ACCENT"]);
  const startTime = performance.now();
  let frame = 0;
  let lastRenderMs = 0;
  let stopped = false;
  let drawnLines: 0 | 1 | 3 = 0;
  const domainCounts = new Map<string, number>();
  let latest: IndexProgressEvent = { phase: "discover", completed: 0, total: 0 };

  const describe = (): { label: string; ratio: number | undefined; counts: string; path: string } => {
    const nodes = latest.nodesCount ?? 0;
    const edges = latest.edgesCount ?? 0;
    const domains = [...domainCounts]
      .sort((a, b) => b[1] - a[1])
      .map(([id, n]) => `${id}:${n}`)
      .join(" ");
    switch (latest.phase) {
      case "discover":
        return { label: "discover", ratio: undefined, counts: `${latest.completed} files found`, path: "" };
      case "extract":
        return {
          label: "graph",
          ratio: latest.total > 0 ? latest.completed / latest.total : 0,
          counts: `nodes ${nodes} · edges ${edges}${domains ? ` · ${domains}` : ""}`,
          path: latest.currentPath ?? "",
        };
      default:
        return {
          label: latest.phase,
          ratio: 1,
          counts: `nodes ${nodes} · edges ${edges} · ${latest.indexedFiles ?? latest.completed} files -> sqlite`,
          path: "",
        };
    }
  };

  const draw = (force: boolean): void => {
    if (stopped) return;
    const now = performance.now();
    // The first frame always draws: performance.now() can still be < 35 ms right after startup.
    if (!force && drawnLines !== 0 && now - lastRenderMs < 35) return;
    lastRenderMs = now;

    const cols = stream.columns || 100; // 0 = PTY without a window size
    const hud = !noColor && cols >= HUD_MIN_COLS;
    const elapsed = formatDuration(now - startTime);
    const { label, ratio, counts, path } = describe();
    const pct = ratio === undefined ? "" : `${String(Math.round(ratio * 100)).padStart(3, " ")}%`;
    const progressText = latest.total > 0 ? `${latest.completed}/${latest.total}` : "";

    let prefix = "";
    if (drawnLines === 0) {
      // First draw hides the cursor; only `stop()` returns drawnLines to 0, so this runs once.
      prefix = "\x1b[?25l";
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);
    } else if (drawnLines === 3 && hud) prefix = "\x1b[2A";
    else if (drawnLines === 3) prefix = "\r\x1b[2K\x1b[1A\r\x1b[2K\x1b[1A";

    if (!hud) {
      const filled = Math.round((ratio ?? 0) * ASCII_BAR_WIDTH);
      const bar = `[${"=".repeat(Math.max(0, filled - 1))}${filled > 0 ? ">" : ""}${" ".repeat(ASCII_BAR_WIDTH - filled)}]`;
      const line = [bar, pct.trim(), label, progressText, counts, path].filter((p) => p !== "").join(" ");
      // Keep the bar and percentage; drop the tail when the line overflows.
      const fitted = line.length < cols ? line : `${line.slice(0, Math.max(0, cols - 2))}…`;
      stream.write(`${prefix}\r\x1b[2K${fitted}`);
      drawnLines = 1;
      return;
    }

    const color = accent === "mono" ? "" : latest.phase === "commit" || latest.phase === "done" ? ACCENTS.emerald : ACCENTS[accent];
    const sgr = (code: string, text: string): string => (accent === "mono" ? text : `${code}${text}\x1b[0m`);
    const ring = renderArcFrame(frame++);
    const room = cols - RING_COLS - 3;

    const header = `kolid index · ${label}  ${elapsed}`;
    let bar: string;
    if (ratio === undefined) {
      const pos = frame % BAR_WIDTH;
      bar = `${"─".repeat(pos)}━${"─".repeat(BAR_WIDTH - pos - 1)}`;
    } else {
      const filled = Math.round(ratio * BAR_WIDTH);
      bar = `${"━".repeat(filled)}${"─".repeat(BAR_WIDTH - filled)}`;
    }
    const barLine = `${bar} ${pct}${progressText ? `  ${progressText}` : ""}`;
    const pathRoom = room - counts.length - 3;
    const detail = path && pathRoom >= 12 ? `${counts} │ ${truncateMiddle(path, pathRoom)}` : counts;

    const lines = [
      `${sgr(color, ring[0]!)}  ${sgr("\x1b[1m", truncateMiddle(header, room))}`,
      `${sgr(color, ring[1]!)}  ${sgr(color, truncateMiddle(barLine, room))}`,
      `${sgr(color, ring[2]!)}  ${sgr("\x1b[2m", truncateMiddle(detail, room))}`,
    ];
    stream.write(`${prefix}\r\x1b[2K${lines.join("\n\r\x1b[2K")}`);
    drawnLines = 3;
  };

  const timer = setInterval(() => draw(true), intervalMs);
  timer.unref?.();

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    if (drawnLines === 3) stream.write("\r\x1b[2K\x1b[1A\r\x1b[2K\x1b[1A\r\x1b[2K\x1b[?25h");
    else if (drawnLines === 1) stream.write("\r\x1b[2K\x1b[?25h");
    drawnLines = 0;
  };

  // `finally` never runs when a signal kills the process: restore the cursor, then re-raise
  // the signal (our `once` listener is gone, so the default handler terminates as usual).
  function onSignal(signal: NodeJS.Signals): void {
    stop();
    process.kill(process.pid, signal);
  }

  return {
    active: true,
    update(event: IndexProgressEvent): void {
      latest = event;
      if (event.phase === "extract" && event.domainId !== undefined) {
        domainCounts.set(event.domainId, (domainCounts.get(event.domainId) ?? 0) + 1);
      }
      draw(event.phase === "commit" || event.phase === "done");
    },
    stop,
  };
}
