import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBaseStore, type IndexProgressEvent } from "../packages/store/dist/index.js";
import { LazyDomainRegistry } from "../packages/ingest/dist/index.js";
import { TsDomainProvider } from "../packs/ts/dist/index.js";
import { SqlDomainProvider } from "../packs/sql/dist/index.js";
import { createIndexProgressRenderer } from "../packages/cli/dist/commands/progress.js";

const SGR = /\x1b\[[0-9;]*m/;

function brailleCount(text: string): number {
  return [...text].filter((ch) => ch >= "\u2800" && ch <= "\u28ff").length;
}

function fakeTty(columns: number) {
  const chunks: string[] = [];
  return {
    isTTY: true,
    columns,
    write(chunk: string): boolean {
      chunks.push(chunk);
      return true;
    },
    output: () => chunks.join(""),
  };
}

function extract(completed: number, total: number, domainId: string, currentPath: string, nodesCount: number, edgesCount: number): IndexProgressEvent {
  return { phase: "extract", completed, total, domainId, currentPath, indexedFiles: completed, nodesCount, edgesCount };
}

describe("Kolid Clean Arc HUD (kolid index)", () => {
  it("streams discover -> extract (with nodesCount, edgesCount, domainId) -> commit -> done", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kolid-lattice-"));
    try {
      await mkdir(join(dir, "src"), { recursive: true });
      await writeFile(
        join(dir, "src/a.ts"),
        "export function alpha() { return 1; }\nexport function beta() { return alpha(); }\n",
        "utf8",
      );
      await writeFile(
        join(dir, "src/001.sql"),
        "CREATE TABLE items (id uuid PRIMARY KEY);\n",
        "utf8",
      );

      const registry = new LazyDomainRegistry();
      registry.registerEager(new TsDomainProvider());
      registry.registerEager(new SqlDomainProvider());

      const events: IndexProgressEvent[] = [];
      await buildBaseStore({
        repoRoot: dir,
        baseDbPath: join(dir, ".kolid", "base.db"),
        extractFile: (ctx) => registry.extractFile(ctx),
        onProgress: (ev) => events.push(ev),
      });

      const phases = events.map((e) => e.phase);
      assert.equal(phases[0], "discover");
      assert.ok(phases.includes("extract"));
      assert.ok(phases.includes("commit"));
      assert.equal(phases[phases.length - 1], "done");

      const doneEvent = events[events.length - 1]!;
      assert.equal(doneEvent.indexedFiles, 2);
      assert.ok((doneEvent.nodesCount ?? 0) >= 3);
      assert.ok((doneEvent.edgesCount ?? 0) >= 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("renders the 8×3 Braille ring with header, progress bar, and live counters on a wide TTY", () => {
    const tty = fakeTty(110);
    const renderer = createIndexProgressRenderer({ stream: tty, env: { TERM: "xterm-256color" }, intervalMs: 1000 });
    assert.equal(renderer.active, true);
    // Throttled draws are timing-dependent; assert on the first (unthrottled) frame and the forced commit frame.
    renderer.update(extract(3, 4, "rust", "crates/core/src/lib.rs", 15, 20));
    renderer.update({ phase: "commit", completed: 4, total: 4, indexedFiles: 4, nodesCount: 15, edgesCount: 20 });
    renderer.stop();

    const output = tty.output();
    assert.match(output, /\x1b\[\?25l/);
    assert.ok(brailleCount(output) >= 24, "three rows of eight Braille cells per frame");
    assert.match(output, /kolid index · graph/);
    assert.match(output, /━+─*  75%  3\/4/);
    assert.match(output, /nodes 15 · edges 20 · rust:1 │ crates\/core\/src\/lib\.rs/);
    assert.match(output, /kolid index · commit/);
    assert.match(output, /nodes 15 · edges 20 · 4 files -> sqlite/);
    assert.ok(output.endsWith("\x1b[?25h"), "cursor restored on stop");
  });

  it("degrades to one ASCII line with zero Braille and zero color under NO_COLOR=1", () => {
    const tty = fakeTty(120);
    const renderer = createIndexProgressRenderer({ stream: tty, env: { TERM: "xterm", NO_COLOR: "1" }, intervalMs: 1000 });
    renderer.update(extract(16, 25, "ts", "src/a.ts", 3, 4));
    renderer.stop();

    const output = tty.output();
    assert.equal(brailleCount(output), 0);
    assert.doesNotMatch(output, SGR);
    assert.match(output, /\[=+> +\] 64% graph 16\/25 nodes 3 · edges 4 · ts:1 src\/a\.ts/);
  });

  it("degrades to ASCII on narrow terminals and erases the HUD rows on resize", () => {
    const narrow = fakeTty(60);
    const r1 = createIndexProgressRenderer({ stream: narrow, env: { TERM: "xterm" }, intervalMs: 1000 });
    r1.update(extract(1, 2, "ts", "src/a.ts", 1, 0));
    r1.stop();
    assert.equal(brailleCount(narrow.output()), 0);
    assert.match(narrow.output(), /\[=+> +\] 50%/);
    assert.ok(narrow.output().split("\r\x1b[2K").every((line) => line.replace(/\x1b\[\?25[hl]/g, "").length < 60));

    const resizing = fakeTty(100);
    const r2 = createIndexProgressRenderer({ stream: resizing, env: { TERM: "xterm" }, intervalMs: 1000 });
    r2.update(extract(1, 2, "ts", "src/a.ts", 1, 0));
    resizing.columns = 60;
    r2.update({ phase: "commit", completed: 2, total: 2, indexedFiles: 2 }); // forced redraw
    r2.stop();
    assert.ok(
      resizing.output().includes("\r\x1b[2K\x1b[1A\r\x1b[2K\x1b[1A\r\x1b[2K[="),
      "rows 2-3 must be erased before the ASCII line replaces row 1",
    );
  });

  it("emits zero bytes on non-TTY streams, CI=true, TERM=dumb, or --no-progress", () => {
    const chunks: string[] = [];
    const write = (c: string): boolean => {
      chunks.push(c);
      return true;
    };
    const renderers = [
      createIndexProgressRenderer({ stream: { isTTY: false, write }, env: {} }),
      createIndexProgressRenderer({ stream: { isTTY: true, columns: 120, write }, env: { CI: "true" } }),
      createIndexProgressRenderer({ stream: { isTTY: true, columns: 120, write }, env: { TERM: "dumb" } }),
      createIndexProgressRenderer({ stream: { isTTY: true, columns: 120, write }, env: {}, enabled: false }),
    ];
    for (const r of renderers) {
      assert.equal(r.active, false);
      r.update(extract(1, 2, "ts", "src/a.ts", 1, 1));
      r.update({ phase: "commit", completed: 2, total: 2 });
      r.stop();
    }
    assert.equal(chunks.join("").length, 0);
  });

  it("colors the ring from KOLID_ACCENT (6 accents, gold fallback) and switches to emerald on commit", () => {
    const codes: Record<string, string | undefined> = {
      gold: "\x1b[38;5;220m",
      cyan: "\x1b[38;5;51m",
      emerald: "\x1b[38;5;42m",
      violet: "\x1b[38;5;141m",
      crimson: "\x1b[38;5;161m",
      mono: undefined,
      "not-a-color": "\x1b[38;5;220m",
    };
    for (const [accent, code] of Object.entries(codes)) {
      const tty = fakeTty(100);
      const r = createIndexProgressRenderer({ stream: tty, env: { TERM: "xterm", KOLID_ACCENT: accent }, intervalMs: 1000 });
      r.update(extract(1, 2, "ts", "src/a.ts", 1, 0));
      r.stop();
      const output = tty.output();
      assert.ok(brailleCount(output) > 0, accent);
      if (code === undefined) assert.doesNotMatch(output, SGR, "mono emits no color");
      else assert.ok(output.includes(`${code}⠀`) || output.includes(code), `${accent} uses ${JSON.stringify(code)}`);
      if (code !== undefined) {
        for (const other of new Set(Object.values(codes))) {
          if (other !== undefined && other !== code) assert.ok(!output.includes(other), `${accent} must not use ${JSON.stringify(other)}`);
        }
      }
    }

    const tty = fakeTty(100);
    const r = createIndexProgressRenderer({ stream: tty, env: { TERM: "xterm", KOLID_ACCENT: "cyan" }, intervalMs: 1000 });
    r.update({ phase: "commit", completed: 2, total: 2, indexedFiles: 2 });
    r.stop();
    assert.ok(tty.output().includes("\x1b[38;5;42m"), "commit phase switches to emerald");
  });

  it("hooks SIGINT/SIGTERM only while the HUD is drawn and removes them on stop()", () => {
    const before = { int: process.listenerCount("SIGINT"), term: process.listenerCount("SIGTERM") };
    const renderers = [fakeTty(100), fakeTty(60)].map((tty) =>
      createIndexProgressRenderer({ stream: tty, env: { TERM: "xterm" }, intervalMs: 1000 }),
    );
    for (const r of renderers) r.update(extract(1, 2, "ts", "src/a.ts", 1, 0));
    assert.equal(process.listenerCount("SIGINT"), before.int + 2);
    assert.equal(process.listenerCount("SIGTERM"), before.term + 2);
    for (const r of renderers) {
      r.stop();
      r.stop();
    }
    assert.deepEqual({ int: process.listenerCount("SIGINT"), term: process.listenerCount("SIGTERM") }, before);

    const inactive = createIndexProgressRenderer({ stream: fakeTty(100), env: { CI: "true" } });
    inactive.update(extract(1, 2, "ts", "src/a.ts", 1, 0));
    assert.deepEqual({ int: process.listenerCount("SIGINT"), term: process.listenerCount("SIGTERM") }, before);
  });

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    it(`restores the cursor and still terminates on ${signal}`, () => {
      const progressUrl = new URL("../packages/cli/dist/commands/progress.js", import.meta.url).href;
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
        import { writeSync } from "node:fs";
        const { createIndexProgressRenderer } = await import(${JSON.stringify(progressUrl)});
        const r = createIndexProgressRenderer({
          stream: { isTTY: true, columns: 100, write: (c) => { writeSync(1, c); return true; } },
          env: { TERM: "xterm" },
          intervalMs: 1000,
        });
        r.update({ phase: "extract", completed: 1, total: 2, domainId: "ts", currentPath: "a.ts" });
        process.kill(process.pid, ${JSON.stringify(signal)});
        setTimeout(() => writeSync(1, "SURVIVED"), 2000);
      `], { encoding: "utf8", timeout: 10000 });
      assert.equal(child.signal, signal, "the original signal must still terminate the process");
      assert.ok(child.stdout.includes("\x1b[?25l"));
      assert.ok(child.stdout.endsWith("\x1b[?25h"), "cursor restored before exit");
    });
  }

  it("restores the cursor when indexing throws mid-run", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kolid-hud-throw-"));
    const tty = fakeTty(100);
    try {
      await writeFile(join(dir, "a.ts"), "export const a = 1;\n", "utf8");
      await writeFile(join(dir, "b.ts"), "export const b = 2;\n", "utf8");
      const renderer = createIndexProgressRenderer({ stream: tty, env: { TERM: "xterm" }, intervalMs: 1000 });
      // Mirrors runIndexCommand: the renderer is stopped in `finally`.
      await assert.rejects(async () => {
        try {
          await buildBaseStore({
            repoRoot: dir,
            baseDbPath: join(dir, ".kolid", "base.db"),
            extractFile: async () => {
              throw new Error("extractor crashed");
            },
            onProgress: (ev) => renderer.update(ev),
          });
        } finally {
          renderer.stop();
        }
      }, /extractor crashed/);
      const output = tty.output();
      assert.ok(output.includes("\x1b[?25l"));
      assert.ok(output.lastIndexOf("\x1b[?25h") > output.lastIndexOf("\x1b[?25l"));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

/** `script` of util-linux gives a command a real terminal. */
const hasTerminal = spawnSync("script", ["-qec", "true", "/dev/null"]).status === 0;

describe("Animation in a terminal", { skip: !hasTerminal && "needs script from util-linux" }, () => {
  const cli = join(process.cwd(), "packages/cli/dist/bin.js");
  const inTerminal = async (command: string): Promise<string> => {
    const dir = await mkdtemp(join(tmpdir(), "kolid-anim-"));
    try {
      await writeFile(join(dir, "a.ts"), "export const a = () => 1;\nexport const b = () => a();\n");
      for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x"]]) spawnSync("git", args, { cwd: dir });
      const { CI: _, NO_COLOR: __, ...env } = process.env;
      return spawnSync("script", ["-qec", `stty cols 120; ${command.replace("kolid", `"${process.execPath}" "${cli}"`)}`, "/dev/null"], {
        cwd: dir, encoding: "utf8", env: { ...env, TERM: "xterm-256color", NODE_NO_WARNINGS: "1" }, timeout: 30_000,
      }).stdout;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };

  for (const command of ["kolid index", "kolid impact a"]) {
    it(`draws while "${command}" builds, then clears before the result`, async () => {
      const out = await inTerminal(command);
      assert.ok(brailleCount(out) > 0, out);
      const shown = out.lastIndexOf("\x1b[?25h");
      assert.ok(shown > out.lastIndexOf("\x1b[?25l"), "the cursor comes back");
      assert.equal(brailleCount(out.slice(shown)), 0, "no frame after the result");
      assert.match(out.slice(shown), command === "kolid index" ? /\[kolid index\] indexed=/ : /Target: ts:\/\/a\.ts#a/);
    });
  }

  it("stays off when asked", async () => {
    assert.equal(brailleCount(await inTerminal("kolid index --no-progress")), 0);
  });
});
