import type { IndexProgressEvent } from "@kolid/store";

/**
 * Signature Kolid Graph-Lattice Core animation frames:
 * Two graph nodes firing an edge pulse and locking into a diamond cluster.
 */
const LATTICE_FRAMES = [
  "◇─·─◇",
  "◈─·─◇",
  "◈──◈─◇",
  "◈══◈──◈",
  "❖══◈══❖",
  "◈══◈──◈",
  "◇──◈─◈",
  "◇─·─◈",
] as const;

const LATTICE_COMMIT_FRAMES = [
  "◈══❖══◈",
  "❖══❖══❖",
] as const;

const DNA_SLOTS = 14;
const TWO_LINE_MIN_COLS = 88;

interface DomainVisualSpec {
  glyph: string;
  monoGlyph: string;
  ansiColor: string;
  label: string;
}

const DOMAIN_VISUALS: Record<string, DomainVisualSpec> = {
  ts: { glyph: "◆", monoGlyph: "T", ansiColor: "\x1b[36m", label: "ts" },          // Cyan AST diamond
  sql: { glyph: "⬡", monoGlyph: "S", ansiColor: "\x1b[33m", label: "sql" },        // Amber Schema hex
  rust: { glyph: "⬢", monoGlyph: "R", ansiColor: "\x1b[38;5;209m", label: "rs" },  // Coral Crate solid hex (1-cell wide)
  json: { glyph: "◫", monoGlyph: "J", ansiColor: "\x1b[32m", label: "json" },      // Emerald Spec block
  go: { glyph: "◈", monoGlyph: "G", ansiColor: "\x1b[34m", label: "go" },
};

const DEFAULT_DOMAIN_VISUAL: DomainVisualSpec = {
  glyph: "◇",
  monoGlyph: "·",
  ansiColor: "\x1b[35m",
  label: "other",
};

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
  if (maxLen <= 3 || text.length <= maxLen) return text;
  const keep = maxLen - 1;
  const left = Math.floor(keep * 0.38);
  const right = keep - left;
  return `${text.slice(0, left)}…${text.slice(text.length - right)}`;
}

/**
 * Render a 14-slot Polyglot DNA Ribbon where each slot lights up with the
 * single-cell domain glyph (◆ TS, ⬡ SQL, ⬢ Rust, ◫ JSON, ◈ Go) of that slice of the repo.
 */
function renderPolyglotDnaRibbon(
  completed: number,
  total: number,
  slotDomains: readonly (string | undefined)[],
  noColor: boolean,
): { rendered: string; visibleWidth: number } {
  const filledCount =
    total > 0
      ? Math.max(0, Math.min(DNA_SLOTS, Math.round((completed / total) * DNA_SLOTS)))
      : 0;

  const parts: string[] = [];
  for (let i = 0; i < DNA_SLOTS; i++) {
    if (i < filledCount) {
      const domId = slotDomains[i];
      const spec =
        domId !== undefined ? (DOMAIN_VISUALS[domId] ?? DEFAULT_DOMAIN_VISUAL) : DEFAULT_DOMAIN_VISUAL;
      if (noColor) {
        parts.push(spec.monoGlyph);
      } else {
        parts.push(`${spec.ansiColor}${spec.glyph}\x1b[0m`);
      }
    } else {
      parts.push(noColor ? "·" : "\x1b[2m┄\x1b[0m");
    }
  }

  return {
    rendered: parts.join(" "),
    visibleWidth: DNA_SLOTS * 2 - 1,
  };
}

/**
 * Bespoke Kolid Graph-Lattice Telemetry HUD for `kolid index`:
 * - Line 1: Pulsing Graph-Lattice Core (`◈══◈──◈`) + Polyglot Repo DNA Ribbon + % + elapsed
 * - Line 2: Live topology counters (`nodes · edges · domain breakdown`) + active file path
 * - Automatically collapses to 1 line on narrow terminals (< 88 cols) and clears line 2
 *   cleanly if the terminal is resized mid-run.
 * - Emits 0 bytes on non-TTY streams, CI, or when `--no-progress` is passed.
 */
export function createIndexProgressRenderer(
  options: IndexProgressRendererOptions = {},
): IndexProgressRenderer {
  const stream = options.stream ?? process.stderr;
  const env = options.env ?? process.env;
  const intervalMs = options.intervalMs ?? 75;

  const isCi = env["CI"] === "true" || env["CI"] === "1";
  const isDumb = env["TERM"] === "dumb";
  const noColor = env["NO_COLOR"] !== undefined;
  const active =
    options.enabled !== false &&
    stream.isTTY === true &&
    !isCi &&
    !isDumb;

  if (!active) {
    return {
      active: false,
      update: () => {},
      stop: () => {},
    };
  }

  const startTime = performance.now();
  let frameIndex = 0;
  let lastRenderMs = 0;
  let stopped = false;
  let drawnLines: 0 | 1 | 2 = 0;

  const slotDomains: Array<string | undefined> = Array.from({ length: DNA_SLOTS }, () => undefined);
  const domainCounts = new Map<string, number>();

  let latestEvent: IndexProgressEvent = {
    phase: "discover",
    completed: 0,
    total: 0,
  };

  const cCyan = noColor ? "" : "\x1b[36m";
  const cBold = noColor ? "" : "\x1b[1m";
  const cDim = noColor ? "" : "\x1b[2m";
  const cEmerald = noColor ? "" : "\x1b[32m";
  const cReset = noColor ? "" : "\x1b[0m";

  const formatDomainSummary = (): string => {
    if (domainCounts.size === 0) return "";
    const order = ["ts", "sql", "rust", "json"];
    const items: string[] = [];
    for (const id of order) {
      const cnt = domainCounts.get(id);
      if (cnt !== undefined && cnt > 0) {
        const label = DOMAIN_VISUALS[id]?.label ?? id;
        items.push(`${label}:${cnt}`);
      }
    }
    for (const [id, cnt] of domainCounts) {
      if (!order.includes(id) && cnt > 0) {
        items.push(`${id}:${cnt}`);
      }
    }
    return items.join(" ");
  };

  const draw = (force: boolean): void => {
    if (stopped) return;
    const now = performance.now();
    if (!force && now - lastRenderMs < 35) return;
    lastRenderMs = now;

    const cols = stream.columns ?? 100;
    const twoLineMode = cols >= TWO_LINE_MIN_COLS;
    const elapsed = formatDuration(now - startTime);

    const isCommit = latestEvent.phase === "commit" || latestEvent.phase === "done";
    const pulse = isCommit
      ? LATTICE_COMMIT_FRAMES[frameIndex % LATTICE_COMMIT_FRAMES.length]!
      : LATTICE_FRAMES[frameIndex % LATTICE_FRAMES.length]!;
    frameIndex++;

    const pulseColor = isCommit ? cEmerald : cCyan;

    let line1: string;
    let line2: string;

    if (latestEvent.phase === "discover") {
      const ribbon = renderPolyglotDnaRibbon(0, 0, slotDomains, noColor);
      line1 =
        `${pulseColor}${pulse}${cReset}  ${cBold}kolid${cReset}${cDim}·discover${cReset}  ` +
        `${ribbon.rendered}  ${cDim}${latestEvent.completed} files · ${elapsed}${cReset}`;
      line2 = `  ${cDim}╰─ scanning workspace tree & pruning ignored dirs…${cReset}`;
    } else if (latestEvent.phase === "extract") {
      const pct =
        latestEvent.total > 0
          ? Math.round((latestEvent.completed / latestEvent.total) * 100)
          : 0;
      const ribbon = renderPolyglotDnaRibbon(
        latestEvent.completed,
        latestEvent.total,
        slotDomains,
        noColor,
      );
      const countStr = `(${latestEvent.completed}/${latestEvent.total})`;
      line1 =
        `${pulseColor}${pulse}${cReset}  ${cBold}kolid${cReset}${cDim}·graph${cReset}     ` +
        `${ribbon.rendered}  ${cBold}${String(pct).padStart(3, " ")}%${cReset} ${cDim}${countStr} ${elapsed}${cReset}`;

      const nodes = latestEvent.nodesCount ?? 0;
      const edges = latestEvent.edgesCount ?? 0;
      const domBreakdown = formatDomainSummary();
      const leftMeta =
        `  ╰─ nodes ${nodes} · edges ${edges}` +
        (domBreakdown.length > 0 ? ` · ${domBreakdown}` : "");

      const maxFileChars = cols - leftMeta.length - 5;
      const fileTail =
        latestEvent.currentPath !== undefined && maxFileChars >= 12
          ? `  │  ${truncateMiddle(latestEvent.currentPath, maxFileChars)}`
          : "";
      line2 = `${cDim}${leftMeta}${fileTail}${cReset}`;
    } else {
      const ribbon = renderPolyglotDnaRibbon(1, 1, slotDomains, noColor);
      const nodes = latestEvent.nodesCount ?? 0;
      const edges = latestEvent.edgesCount ?? 0;
      line1 =
        `${pulseColor}${pulse}${cReset}  ${cBold}kolid${cReset}${cDim}·commit${cReset}    ` +
        `${ribbon.rendered}  ${cEmerald}100%${cReset} ${cDim}locking WAL · ${elapsed}${cReset}`;
      line2 =
        `  ${cDim}╰─ nodes ${nodes} · edges ${edges} · ${latestEvent.indexedFiles ?? latestEvent.completed} files -> sqlite${cReset}`;
    }

    if (drawnLines === 0) {
      stream.write("\x1b[?25l");
    } else if (drawnLines === 2 && twoLineMode) {
      stream.write("\x1b[1A");
    } else if (drawnLines === 2 && !twoLineMode) {
      // Clear line 2 before moving up to line 1 on dynamic terminal resize
      stream.write("\r\x1b[2K\x1b[1A");
    }

    if (twoLineMode) {
      stream.write(`\r\x1b[2K${line1}\n\r\x1b[2K${line2}`);
      drawnLines = 2;
    } else {
      stream.write(`\r\x1b[2K${line1}`);
      drawnLines = 1;
    }
  };

  const timer = setInterval(() => {
    draw(true);
  }, intervalMs);
  timer.unref?.();

  return {
    active: true,
    update(event: IndexProgressEvent): void {
      latestEvent = event;
      if (event.phase === "extract" && event.domainId !== undefined) {
        domainCounts.set(event.domainId, (domainCounts.get(event.domainId) ?? 0) + 1);
        if (event.total > 0) {
          const slotIdx = Math.min(
            DNA_SLOTS - 1,
            Math.floor(((event.completed - 1) / event.total) * DNA_SLOTS),
          );
          if (slotIdx >= 0) {
            slotDomains[slotIdx] = event.domainId;
          }
        }
      }
      draw(event.phase === "commit" || event.phase === "done");
    },
    stop(): void {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      if (drawnLines === 2) {
        stream.write("\x1b[1A\r\x1b[2K\n\r\x1b[2K\x1b[1A\r\x1b[?25h");
      } else if (drawnLines === 1) {
        stream.write("\r\x1b[2K\x1b[?25h");
      }
      drawnLines = 0;
    },
  };
}
