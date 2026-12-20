import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBaseStore, type IndexProgressEvent } from "../packages/store/dist/index.js";
import { LazyDomainRegistry } from "../packages/ingest/dist/index.js";
import { TsDomainProvider } from "../packs/ts/dist/index.js";
import { SqlDomainProvider } from "../packs/sql/dist/index.js";
import { createIndexProgressRenderer } from "../packages/cli/dist/commands/progress.js";

describe("Kolid Graph-Lattice Telemetry HUD (kolid index)", () => {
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

  it("renders pulsing Graph-Lattice Core, Polyglot DNA glyphs, and 2-line telemetry on wide TTY (>= 88 cols)", () => {
    const chunks: string[] = [];
    const wideTty = {
      isTTY: true,
      columns: 110,
      write(chunk: string): boolean {
        chunks.push(chunk);
        return true;
      },
    };

    const renderer = createIndexProgressRenderer({
      stream: wideTty,
      env: { TERM: "xterm-256color" },
      intervalMs: 1000,
    });
    assert.equal(renderer.active, true);

    renderer.update({ phase: "discover", completed: 4, total: 4 });
    renderer.update({
      phase: "extract",
      completed: 1,
      total: 4,
      domainId: "ts",
      currentPath: "packages/sarif/src/ratchet.ts",
      indexedFiles: 1,
      nodesCount: 8,
      edgesCount: 12,
    });
    renderer.update({
      phase: "extract",
      completed: 3,
      total: 4,
      domainId: "rust",
      currentPath: "crates/core/src/lib.rs",
      indexedFiles: 3,
      nodesCount: 15,
      edgesCount: 20,
    });
    renderer.update({
      phase: "commit",
      completed: 4,
      total: 4,
      indexedFiles: 4,
      nodesCount: 15,
      edgesCount: 20,
    });
    renderer.stop();

    const output = chunks.join("");
    assert.match(output, /\x1b\[\?25l/); // cursor hidden
    assert.match(output, /[◇◈❖]/); // Kolid Graph-Lattice Core glyphs
    assert.match(output, /◆/); // TS domain glyph
    assert.match(output, /⬢/); // single-cell Rust glyph
    assert.match(output, /nodes 15 · edges 20/); // live topology counters
    assert.match(output, /\x1b\[\?25h/); // cursor restored on stop
  });

  it("collapses cleanly to 1-line mode on narrow terminals (< 88 cols) and clears line 2 on dynamic resize", () => {
    const chunks: string[] = [];
    const resizableTty = {
      isTTY: true,
      columns: 100,
      write(chunk: string): boolean {
        chunks.push(chunk);
        return true;
      },
    };

    const renderer = createIndexProgressRenderer({
      stream: resizableTty,
      env: { TERM: "xterm-256color", NO_COLOR: "1" },
      intervalMs: 1000,
    });

    // First draw at 100 cols -> 2-line mode
    renderer.update({
      phase: "extract",
      completed: 1,
      total: 2,
      domainId: "rust",
      currentPath: "crates/core/src/lib.rs",
    });

    // Shrink terminal below 88 cols mid-run -> must clear line 2 before moving up
    resizableTty.columns = 72;
    renderer.update({
      phase: "extract",
      completed: 2,
      total: 2,
      domainId: "rust",
      currentPath: "crates/core/src/lib.rs",
    });
    renderer.stop();

    const output = chunks.join("");
    assert.ok(
      output.includes("\r\x1b[2K\x1b[1A"),
      "shrinking from 2-line to 1-line mode must erase line 2 before cursor-up",
    );
    assert.match(output, /R/);
  });

  it("emits zero bytes on non-TTY streams, CI, or when disabled", () => {
    const chunks: string[] = [];
    const nonTty = {
      isTTY: false,
      write(chunk: string): boolean {
        chunks.push(chunk);
        return true;
      },
    };

    const r1 = createIndexProgressRenderer({ stream: nonTty, env: {} });
    assert.equal(r1.active, false);
    r1.update({ phase: "extract", completed: 1, total: 2, domainId: "ts" });
    r1.stop();

    const r2 = createIndexProgressRenderer({
      stream: { isTTY: true, write: (c) => { chunks.push(c); return true; } },
      env: { CI: "true" },
    });
    assert.equal(r2.active, false);
    r2.update({ phase: "commit", completed: 2, total: 2 });
    r2.stop();

    assert.equal(chunks.length, 0);
  });
});
