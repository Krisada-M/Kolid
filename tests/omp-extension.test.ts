import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import kolidExtension, { formatKolidStatus, parseStyleCheck, type StyleMode } from "../extensions/kolid/index.ts";

const cli = fileURLToPath(new URL("../packages/cli/dist/bin.js", import.meta.url));
const plainTheme = { fg: (_color: string, text: string) => text };
const unbold = (text: string | undefined) => text?.replace(/\x1b\[(1|22)m/g, "");

// Behavior is switched by marker files in the project, so each test drives the fake without rewriting it.
const FAKE_KOLID = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync("calls", args.join(" ") + "\\n");
if (fs.existsSync("broken")) process.exit(3);
// A real child that never exits is the only way to exercise execFile's own timeout.
if (fs.existsSync("hang")) setInterval(() => {}, 1000);
else if (args[0] === "status") {
  const worktreeSync = fs.existsSync("drift") ? { state: "drift-detected", dirtyCount: 2 } : { state: "in-sync", dirtyCount: 0 };
  console.log(JSON.stringify(fs.existsSync("noindex") ? { indexed: false } : { coverage: { supportedCoveragePct: 100, totalIndexedFiles: 7 }, worktreeSync }));
} else if (fs.existsSync("style-broken")) {
  console.error("kolid style: Invalid SARIF document");
  process.exitCode = 1;
} else if (fs.existsSync("legacy")) {
  console.log("[kolid check] new=25 blocking=25 unchanged=0 shrunk=0");
  for (let i = 1; i <= 25; i++) console.error("NEW [error] kolid-style/kolid/style-forbid-any at src/f" + i + ".ts:1 (0123456789): Avoid the any type");
  process.exitCode = 1;
} else if (fs.existsSync("violations")) {
  console.log("[kolid check] new=1 blocking=1 unchanged=0 shrunk=0");
  console.error("NEW [error] kolid-style/kolid/style-forbid-any at src/a.ts:2 (0123456789): Avoid the any type");
  process.exitCode = 1;
} else console.log("[kolid check] new=0 blocking=0 unchanged=0 shrunk=0");
`;

function fixture(t: TestContext): string {
  const cwd = mkdtempSync(join(tmpdir(), "kolid-omp-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  return cwd;
}

function env(t: TestContext, name: string, value: string | undefined): void {
  const previous = process.env[name];
  const set = (next: string | undefined) => {
    if (next === undefined) delete process.env[name];
    else process.env[name] = next;
  };
  t.after(() => set(previous));
  set(value);
}

function fakeKolid(t: TestContext): void {
  const bin = fixture(t);
  writeFileSync(join(bin, "kolid"), FAKE_KOLID);
  chmodSync(join(bin, "kolid"), 0o755);
  env(t, "PATH", bin);
  env(t, "NO_COLOR", undefined);
  env(t, "XDG_CONFIG_HOME", fixture(t));
}

function styled(cwd: string, guide = "Prefer named exports.\n"): string {
  mkdirSync(join(cwd, ".kolid"), { recursive: true });
  writeFileSync(join(cwd, ".kolid", "style.md"), guide);
  return cwd;
}

type Handler = (event: unknown, ctx: unknown) => unknown;
type Command = { handler(args: string, ctx: unknown): unknown };

function harness(cwd: string, { hasUI = true, kind = "main" } = {}) {
  // Timers are injected through ctx, so tests fire them by hand instead of waiting.
  const timeouts = new Set<() => unknown>();
  const intervals = new Map<() => void, number>();
  const statuses: (string | undefined)[] = [];
  const notices: string[] = [];
  const ctx = {
    cwd,
    hasUI,
    agent: { kind },
    isIdle: () => false,
    ui: {
      theme: plainTheme,
      setStatus: (_key: string, text: string | undefined) => void statuses.push(text),
      notify: (message: string) => void notices.push(message),
    },
    setTimeout: (fn: () => unknown, ms: number) => {
      assert.equal(ms, 400);
      timeouts.add(fn);
      return fn;
    },
    setInterval: (fn: () => void, ms: number) => {
      intervals.set(fn, ms);
      return fn;
    },
    clearTimer: (timer: unknown) => {
      timeouts.delete(timer as () => unknown);
      intervals.delete(timer as () => void);
    },
  };
  const handlers = new Map<string, Handler>();
  const commands = new Map<string, Command>();
  kolidExtension({
    on: (name, handler) => void handlers.set(name, handler as unknown as Handler),
    registerCommand: (name, command) => void commands.set(name, command as unknown as Command),
  });
  const emit = (name: string, event: unknown = {}, context: unknown = ctx) => handlers.get(name)!(event, context);
  /** Fires the queued debounce timer; resolves when that kolid run has published. */
  const fire = () => {
    assert.equal(timeouts.size, 1, "exactly one debounced run is queued");
    const [timer] = timeouts;
    timeouts.clear();
    return Promise.resolve(timer!());
  };
  /** Ticks the pulse until it stops itself. */
  const tick = () => {
    for (const fn of [...intervals.keys()]) fn();
  };
  const drain = () => {
    let ticks = 0;
    for (; intervals.size > 0; ticks++) {
      assert.ok(ticks < 100, "the pulse settles");
      tick();
    }
    return ticks;
  };
  /** Runs the queued kolid check, then lets the pulse finish. */
  const settle = async () => {
    await fire();
    drain();
  };
  const edit = (event: object = {}) =>
    emit("tool_result", { toolName: "edit", content: [{ type: "text", text: "edited" }], ...event }) as
    Promise<{ content: { type: string; text: string }[] } | undefined>;
  return {
    ctx, emit, fire, tick, drain, settle, edit, timeouts, intervals, statuses, notices,
    pulse: () => commands.get("kolid-pulse")!.handler("", ctx),
    status: () => unbold(statuses.at(-1)),
    command: (args: string) => commands.get("kolid-style")!.handler(args, ctx),
    calls: () => (existsSync(join(cwd, "calls")) ? readFileSync(join(cwd, "calls"), "utf8").trim().split("\n") : []),
  };
}

test("status row covers OFF, SYNCED, DRIFT, STYLE ERR, and IDLE", (t) => {
  env(t, "NO_COLOR", undefined);
  const coverage = { supportedCoveragePct: 98, totalIndexedFiles: 7 };
  const inSync = { coverage, worktreeSync: { state: "in-sync", dirtyCount: 0 } };
  const drift = { coverage, worktreeSync: { state: "drift-detected", dirtyCount: 3 } };
  const line = (report: unknown, errors = 0, mode: StyleMode = "strict") =>
    unbold(formatKolidStatus({ report, errors, mode }, plainTheme));

  assert.equal(line({ indexed: false }, 2), "○ kolid ──────── OFF");
  assert.equal(line(inSync), "● kolid ──────── 98% · SYNCED · STRICT");
  assert.equal(line(drift, 0, "warn"), "◐ kolid ──────── 98% · Δ3 DRIFT · WARN");
  assert.equal(line(drift, 4), "✕ kolid ──────── 98% · STYLE 4 ERR");
  assert.equal(line(inSync, 0, "off"), "● kolid ──────── 98% · SYNCED · OFF");
  for (const unknown of [undefined, null, "text", {}, { coverage }]) assert.equal(line(unknown), "○ kolid ──────── IDLE");
});

test("KOLID_ACCENT falls back to gold and NO_COLOR degrades to plain ASCII", (t) => {
  env(t, "NO_COLOR", undefined);
  env(t, "KOLID_ACCENT", "cyan");
  const truecolor = { ...plainTheme, getColorMode: () => "truecolor" };
  const report = { coverage: { supportedCoveragePct: 100 }, worktreeSync: { state: "drift-detected", dirtyCount: 1 } };
  const busy = () => formatKolidStatus({ report, errors: 0, mode: "strict", frame: 0, checking: true }, truecolor);

  assert.match(busy(), /\x1b\[38;2;34;211;238m/);
  const comet = formatKolidStatus({ report, errors: 0, mode: "off", frame: 0 }, truecolor);
  assert.match(comet, /\x1b\[38;2;22;137;155m─/, "the comet tail is a darker accent");
  process.env["KOLID_ACCENT"] = "bogus";
  const gold = busy();
  delete process.env["KOLID_ACCENT"];
  assert.equal(gold, busy());
  assert.match(gold, /\x1b\[38;2;255;206;86m/);
  process.env["KOLID_ACCENT"] = "mono";
  assert.doesNotMatch(busy(), /\x1b\[38;/);

  process.env["NO_COLOR"] = "1";
  const loud = { ...truecolor, fg: (_color: string, text: string) => `\x1b[31m${text}` };
  const idle = formatKolidStatus({ report, errors: 0, mode: "strict" }, loud);
  assert.equal(idle, "! kolid -------- 100% - d1 DRIFT - STRICT");
  const frames = [0, 3, 9, 12].map((frame) =>
    formatKolidStatus({ report, errors: 0, mode: "strict", frame, checking: true }, loud));
  assert.deepEqual(frames, ["---==---", "------==", "==------", "---==---"].map((rail) => `+ kolid ${rail} CHECKING STYLE - STRICT`));
});

test("each busy state has its own animation", (t) => {
  env(t, "NO_COLOR", undefined);
  const report = { coverage: { supportedCoveragePct: 100, totalIndexedFiles: 7 } };
  const busy = (view: { report?: unknown; errors?: number; checking?: boolean; arc?: boolean }) =>
    unbold(formatKolidStatus({ report, errors: 0, mode: "strict", frame: 0, checking: true, ...view }, plainTheme));

  assert.match(busy({ report: undefined })!, /^[\u2800-\u28ff]{5} kolid SCANNING GRAPH · STRICT$/);
  assert.equal(busy({}), "❖ kolid · CHECKING STYLE   STRICT ");
  assert.match(busy({ errors: 2 })!, /^[\u2800-\u28ff]{3} kolid  RECHECKING 2 ERR  · STRICT$/);
  // A tool pulse is the Micro-Arc, whatever is known about the repository.
  for (const view of [{}, { report: undefined }, { checking: false }]) {
    assert.match(busy({ ...view, arc: true })!, /^[\u2800-\u28ff]{3} kolid  CHECKING…  · STRICT$/);
  }
  assert.match(busy({ checking: false })!, /^◈ kolid [━─]{8} SYNCING · 7f · STRICT$/);
});

test("style check output from the real CLI yields file, line, and rule", (t) => {
  const cwd = fixture(t);
  writeFileSync(join(cwd, "kolid.json"), JSON.stringify({ version: 1, domains: {}, style: { constraints: { forbidAny: true } } }));
  mkdirSync(join(cwd, "app", "(auth)"), { recursive: true });
  writeFileSync(join(cwd, "app", "(auth)", "page.ts"), "export const a = 1;\nexport const b: any = a;\n");
  const out = spawnSync(process.execPath, [cli, "style", "check", "--ratchet"], { cwd, encoding: "utf8" });
  assert.deepEqual(parseStyleCheck(out.status ?? -1, out.stdout, out.stderr), {
    count: 1,
    lines: ["app/(auth)/page.ts:2 kolid/style-forbid-any"],
  });
  // Exit 1 without a ratchet summary is a crash, not a clean or a failing check.
  assert.equal(parseStyleCheck(1, "", "kolid style: boom\n"), null);
  assert.equal(parseStyleCheck(3, out.stdout, out.stderr), null);
});

test("a fast check still animates, returns the tool result at once, and leaves no timers behind", async (t) => {
  fakeKolid(t);
  const cwd = styled(fixture(t));
  writeFileSync(join(cwd, "violations"), "");
  const h = harness(cwd);
  h.ctx.ui.theme = { ...plainTheme, getColorMode: () => "truecolor" } as typeof plainTheme;
  const plain = (text: string | undefined) => text?.replace(/\x1b\[[0-9;]*m/g, "");
  h.emit("session_start");
  await h.settle();

  const first = h.statuses.length;
  h.emit("tool_execution_start", { toolName: "Edit", toolCallId: "1" });
  assert.equal(h.intervals.size, 1, "the pulse starts with the tool call");
  assert.deepEqual([...h.intervals.values()], [110]);
  const result = h.edit({ toolCallId: "1" });
  await h.fire();
  // No tick has run: the result cannot have waited for the animation.
  assert.equal((await result)?.content.length, 2);
  assert.equal(h.intervals.size, 1);
  h.emit("tool_execution_end", { toolName: "Edit", toolCallId: "1" });
  h.drain();

  const frames = h.statuses.slice(first);
  const settled = frames.pop();
  const lock = frames.pop();
  assert.equal(plain(lock), "✦ kolid ━━━━━━━━ LOCK-IN · STRICT");
  assert.ok(new Set(frames).size >= 4, `${new Set(frames).size} distinct frames`);
  for (const frame of frames) assert.match(plain(frame)!, /^[\u2800-\u28ff]{3} kolid  RECHECKING 1 ERR  · STRICT$/);
  assert.equal(plain(settled), "✕ kolid ──────── 100% · STYLE 1 ERR");
  assert.equal(h.intervals.size + h.timeouts.size, 0);
});

test("the pulse starts with edit and command tools in any casing and spins until they end", async (t) => {
  fakeKolid(t);
  const h = harness(fixture(t));
  h.emit("tool_execution_start", { toolName: "read", toolCallId: "r" });
  assert.equal(h.intervals.size, 0);
  for (const toolName of ["write", "edit", "MultiEdit", "apply_patch", "Bash"]) {
    const each = harness(fixture(t));
    each.emit("tool_execution_start", { toolName, toolCallId: toolName });
    assert.equal(each.intervals.size, 1, toolName);
    each.emit("session_shutdown");
    assert.equal(each.intervals.size, 0);
  }

  h.emit("tool_execution_start", { toolName: "Bash", toolCallId: "b" });
  const [tick] = [...h.intervals.keys()];
  for (let i = 0; i < 30; i++) tick!();
  assert.equal(h.intervals.size, 1, "a running command keeps the pulse alive");
  assert.doesNotMatch(h.status()!, /LOCK-IN/);

  // A context replaced mid-pulse takes over the next frame.
  const later: (string | undefined)[] = [];
  h.emit("before_agent_start", {}, { ...h.ctx, ui: { ...h.ctx.ui, setStatus: (_: string, text?: string) => void later.push(text) } });
  const published = h.statuses.length;
  tick!();
  assert.equal(later.length, 1);
  assert.equal(h.statuses.length, published);

  h.emit("tool_execution_end", { toolName: "Bash", toolCallId: "b" });
  await h.settle();
  assert.equal(h.status(), "● kolid ──────── 100% · SYNCED · OFF");
  assert.equal(h.intervals.size + h.timeouts.size, 0);

  // A lost end event is cleared when the turn ends.
  h.emit("tool_execution_start", { toolName: "bash", toolCallId: "lost" });
  h.emit("agent_end");
  await h.settle();
  assert.equal(h.intervals.size, 0);
});

test("a result waits for the pulse, and a tool call turns it into the Micro-Arc without restarting it", async (t) => {
  fakeKolid(t);
  const cwd = styled(fixture(t));
  const h = harness(cwd);
  const edit = (toolCallId: string) => h.emit("tool_execution_start", { toolName: "edit", toolCallId });
  const end = (toolCallId: string) => h.emit("tool_execution_end", { toolName: "edit", toolCallId });

  h.emit("session_start");
  await h.fire();
  h.tick();
  assert.match(h.status()!, /SCANNING GRAPH/, "the finished check is not shown before the pulse ends");
  edit("1");
  assert.match(h.status()!, /CHECKING…/);
  end("1");
  for (let i = 0; i < 20 && !h.status()!.includes("LOCK-IN"); i++) h.tick();
  assert.match(h.status()!, /LOCK-IN/);
  h.emit("agent_end");
  h.tick();
  assert.equal(h.intervals.size, 1, "a check queued after the lock-in keeps the pulse going");
  await h.settle();

  edit("2");
  const result = h.edit();
  h.tick();
  h.tick();
  h.tick();
  await h.fire();
  await result;
  end("2");
  assert.equal(h.drain(), 3, "the check does not restart the minimum");

  writeFileSync(join(cwd, "noindex"), "");
  h.emit("session_start");
  await h.settle();
  edit("3");
  assert.equal(h.intervals.size, 0, "no animation outside a Kolid project");
});

test("a running command neither hides a finished check nor survives a lost end event", async (t) => {
  fakeKolid(t);
  const cwd = styled(fixture(t));
  const h = harness(cwd);
  h.emit("session_start");
  await h.settle();

  writeFileSync(join(cwd, "violations"), "");
  h.emit("tool_execution_start", { toolName: "bash", toolCallId: "long" });
  void h.edit();
  await h.fire();
  for (let i = 0; i < 5; i++) h.tick();
  assert.match(h.status()!, /RECHECKING 1 ERR/, "the result shows while the command still runs");
  assert.equal(h.intervals.size, 1);

  // `/compact` aborts the command without delivering its end event.
  h.ctx.isIdle = () => true;
  h.tick();
  await h.settle();
  assert.equal(h.status(), "✕ kolid ──────── 100% · STYLE 1 ERR");
  assert.equal(h.intervals.size + h.timeouts.size, 0);
});

test("/kolid-pulse plays CHECKING, LOCK-IN, then the live state, and stops", async (t) => {
  fakeKolid(t);
  const h = harness(styled(fixture(t)));
  h.emit("session_start");
  await h.settle();

  const first = h.statuses.length;
  h.pulse();
  h.drain();
  const frames = h.statuses.slice(first).map(unbold);
  assert.equal(frames.length, 12, "10 spinning frames, the lock-in, and the live state: about 1.2 s");
  for (const frame of frames.slice(0, 10)) assert.match(frame!, /^[\u2800-\u28ff]{3} kolid  CHECKING…  · STRICT$/);
  assert.equal(frames[10], "✦ kolid ━━━━━━━━ LOCK-IN · STRICT");
  assert.equal(frames[11], "● kolid ──────── 100% · SYNCED · STRICT");
  assert.equal(h.intervals.size + h.timeouts.size, 0);
});

test("shutdown releases a waiting tool result and publishes nothing afterwards", async (t) => {
  fakeKolid(t);
  const h = harness(styled(fixture(t)));
  const pending = h.edit();
  void h.fire();
  const published = h.statuses.length;
  h.emit("session_shutdown");
  assert.equal(await pending, undefined);
  h.pulse();
  assert.equal(h.intervals.size + h.timeouts.size, 0);
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.equal(h.statuses.length, published);
});

test("refreshes coalesce, never overlap, follow the repository, and survive a broken or missing CLI", async (t) => {
  fakeKolid(t);
  const cwd = fixture(t);
  const h = harness(cwd);

  h.emit("session_start", {}, { ...h.ctx, hasUI: false });
  h.emit("tool_execution_end", { toolName: "read" });
  assert.equal(h.timeouts.size, 0);

  for (const [name, toolName] of [
    ["session_switch"], ["session_branch"], ["agent_end"],
    ["tool_execution_end", "eval"], ["tool_execution_end", "task"],
    ["tool_result", "write"], ["tool_result", "ast_edit"],
  ] as const) {
    const each = harness(fixture(t));
    each.emit(name, { toolName });
    assert.equal(each.timeouts.size, 1, `${name} ${toolName ?? ""}`);
  }

  h.emit("session_start");
  h.emit("tool_execution_end", { toolName: "bash" });
  h.emit("tool_execution_end", { toolName: "eval" });
  const first = h.fire();
  h.emit("tool_execution_end", { toolName: "bash" });
  h.emit("tool_execution_end", { toolName: "task" });
  assert.equal(h.timeouts.size, 0, "nothing is queued while a run is in flight");
  await first;
  await h.settle();
  assert.deepEqual(h.calls(), ["status --coverage --json", "status --coverage --json"]);
  assert.equal(h.status(), "● kolid ──────── 100% · SYNCED · OFF");

  const other = fixture(t);
  writeFileSync(join(other, "noindex"), "");
  h.emit("session_switch", {}, { ...h.ctx, cwd: other });
  assert.equal(h.status(), undefined, "the previous repository's status is cleared");
  await h.settle();
  assert.equal(h.status(), "○ kolid ──────── OFF");
  h.emit("agent_end", {}, { ...h.ctx, cwd: other });
  const quiet = h.fire();
  assert.equal(h.intervals.size, 0, "no spinner outside a Kolid project");
  await quiet;

  // `/move` emits no event: the next hook notices the new directory and checks it.
  h.emit("before_agent_start", {}, { ...h.ctx, cwd });
  assert.equal(h.status(), undefined);
  await h.settle();
  assert.match(h.status()!, /SYNCED/);

  writeFileSync(join(cwd, "broken"), "");
  h.emit("session_start");
  await h.settle();
  assert.equal(h.status(), "○ kolid ──────── IDLE");
  process.env["PATH"] = other;
  h.emit("session_start");
  await h.settle();
  assert.equal(h.status(), "○ kolid ──────── IDLE");
});

test("a kolid run that exceeds the timeout shows IDLE", async (t) => {
  fakeKolid(t);
  const cwd = fixture(t);
  writeFileSync(join(cwd, "hang"), "");
  const h = harness(cwd);
  h.emit("session_start");
  await h.settle();
  assert.equal(h.status(), "○ kolid ──────── IDLE");
  assert.equal(h.intervals.size + h.timeouts.size, 0);
});

test("strict mode appends violations to the edit result at most twice per user turn", async (t) => {
  fakeKolid(t);
  const cwd = styled(fixture(t));
  writeFileSync(join(cwd, "violations"), "");
  const h = harness(cwd);

  const bounce = async () => {
    const result = h.edit();
    await h.settle();
    return (await result)?.content;
  };
  h.emit("before_agent_start", { systemPrompt: ["base"] });
  assert.deepEqual(await bounce(), [
    { type: "text", text: "edited" },
    { type: "text", text: "[kolid-style] 1 violation(s): src/a.ts:2 kolid/style-forbid-any. Fix them before continuing." },
  ]);
  assert.ok(await bounce());
  assert.equal(await bounce(), undefined);
  assert.equal(h.status(), "✕ kolid ──────── 100% · STYLE 1 ERR");
  h.emit("before_agent_start", { systemPrompt: ["base"] });

  // Parallel edits share one run, so the findings are reported once.
  const [a, b] = [h.edit(), h.edit()];
  await h.fire();
  assert.equal([await a, await b].filter(Boolean).length, 1);
  assert.ok(h.calls().includes("style check"));
  assert.ok(!h.calls().some((call) => call.includes("--ratchet")), "edits never rewrite the baseline");
});

test("a style check without a verdict shows IDLE, never SYNCED or an old error count", async (t) => {
  fakeKolid(t);
  const cwd = styled(fixture(t));
  writeFileSync(join(cwd, "violations"), "");
  const h = harness(cwd);
  h.emit("session_start");
  await h.settle();
  assert.equal(h.status(), "✕ kolid ──────── 100% · STYLE 1 ERR");

  writeFileSync(join(cwd, "style-broken"), "");
  const result = h.edit();
  await h.settle();
  assert.equal(await result, undefined);
  assert.equal(h.status(), "○ kolid ──────── IDLE");

  writeFileSync(join(cwd, "noindex"), "");
  h.emit("session_start");
  await h.settle();
  assert.equal(h.status(), "○ kolid ──────── OFF");
});

test("a failed edit neither runs the gate nor uses up a bounce", async (t) => {
  fakeKolid(t);
  const h = harness(styled(fixture(t)));
  assert.equal(await h.edit({ isError: true }), undefined);
  assert.equal(h.timeouts.size, 0);
});

test("violations in the edited files are listed before older ones", async (t) => {
  fakeKolid(t);
  const cwd = styled(fixture(t));
  writeFileSync(join(cwd, "legacy"), "");
  const h = harness(cwd);
  const report = async (event: object) => {
    const result = h.edit(event);
    await h.fire();
    return (await result)!.content[1]!.text;
  };
  const patched = await report({ input: { input: "@@:open src/f25.ts\n@@:find\na\n@@:rep\nb" } });
  assert.match(patched, /^\[kolid-style\] 25 violation\(s\): src\/f25\.ts:1 kolid\/style-forbid-any; src\/f1\.ts:1 /);
  assert.match(patched, /src\/f19\.ts:1 kolid\/style-forbid-any \(\+5 more, run `kolid style check`\)/);
  const written = await report({ toolName: "write", input: { path: join(cwd, "src/f24.ts"), content: "src/f23.ts" } });
  assert.match(written, /: src\/f24\.ts:1 kolid\/style-forbid-any; src\/f1\.ts:1 /);
});

test("shutdown kills the running child and ignores results that arrive later", async (t) => {
  fakeKolid(t);
  const cwd = styled(fixture(t));
  writeFileSync(join(cwd, "hang"), "");
  const h = harness(cwd);
  h.emit("session_start");
  const started = performance.now();
  const run = h.fire();
  h.emit("session_shutdown");
  await run;
  // Without the abort, the child lives until the 2000 ms execFile timeout.
  assert.ok(performance.now() - started < 1900);
  assert.equal(await h.edit(), undefined);
  h.emit("agent_end");
  assert.equal(h.timeouts.size + h.intervals.size, 0);
});

test("subagents without a status line still get the strict gate", async (t) => {
  fakeKolid(t);
  const cwd = styled(fixture(t));
  writeFileSync(join(cwd, "violations"), "");
  const h = harness(cwd, { hasUI: false });
  const result = h.edit();
  await h.fire();
  assert.equal((await result)?.content.length, 2);
  assert.deepEqual(h.calls(), ["style check"]);
  assert.deepEqual(h.statuses, []);
});

test("/kolid-style persists globally across sessions, worktrees, and subagents", async (t) => {
  fakeKolid(t);
  const configFile = join(process.env["XDG_CONFIG_HOME"]!, "kolid", "style.json");
  const main = harness(styled(fixture(t)));
  main.command("off");
  assert.deepEqual(JSON.parse(readFileSync(configFile, "utf8")), { mode: "off" });

  const worktree = styled(fixture(t));
  const isolated = harness(worktree, { hasUI: false, kind: "sub" });
  assert.equal(isolated.emit("before_agent_start", { systemPrompt: ["base"] }), undefined);
  assert.equal(await isolated.edit(), undefined);
  assert.equal(isolated.timeouts.size, 0);

  const other = harness(worktree);
  assert.equal(other.emit("before_agent_start", { systemPrompt: ["base"] }), undefined);
  other.command("");
  assert.equal(other.notices.at(-1), "Kolid style: off");

  // Extra keys in style.json are preserved when updating mode.
  writeFileSync(configFile, JSON.stringify({ mode: "off", custom: true }));
  other.command("warn");
  assert.deepEqual(JSON.parse(readFileSync(configFile, "utf8")), { mode: "warn", custom: true });

  // Corrupt JSON, non-object JSON, or symlink aborts without overwriting the target.
  for (const invalid of ["{broken", "[]"]) {
    writeFileSync(configFile, invalid);
    other.command("strict");
    assert.match(other.notices.at(-1)!, /^Kolid style: /);
    assert.equal(readFileSync(configFile, "utf8"), invalid);
  }

  const target = join(fixture(t), "real.json");
  writeFileSync(target, JSON.stringify({ mode: "off" }));
  await rm(configFile);
  symlinkSync(target, configFile);
  other.command("strict");
  assert.match(other.notices.at(-1)!, /non-regular file/);
  assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { mode: "off" });

  // A symlinked config directory is refused on both reads and writes.
  const linkedConfig = fixture(t);
  const realDir = fixture(t);
  writeFileSync(join(realDir, "style.json"), JSON.stringify({ mode: "off" }));
  symlinkSync(realDir, join(linkedConfig, "kolid"));
  env(t, "XDG_CONFIG_HOME", linkedConfig);
  other.command("strict");
  assert.match(other.notices.at(-1)!, /non-directory/);
  assert.deepEqual(JSON.parse(readFileSync(join(realDir, "style.json"), "utf8")), { mode: "off" });
  other.command("");
  assert.equal(other.notices.at(-1), "Kolid style: strict", "symlinked config dir is ignored on read");

  // Relative XDG_CONFIG_HOME is ignored per XDG spec and falls back to HOME.
  const home = fixture(t);
  env(t, "HOME", home);
  env(t, "XDG_CONFIG_HOME", "relative-config");
  other.command("warn");
  assert.deepEqual(JSON.parse(readFileSync(join(home, ".config", "kolid", "style.json"), "utf8")), { mode: "warn" });
});

test("/kolid-style switches between strict, warn, and off", async (t) => {
  fakeKolid(t);
  const cwd = styled(fixture(t));
  writeFileSync(join(cwd, "violations"), "");
  const h = harness(cwd);

  h.command("warn");
  await h.fire();
  assert.equal(await h.edit(), undefined, "warn does not touch the tool result");
  await h.settle();
  assert.equal(h.status(), "✕ kolid ──────── 100% · STYLE 1 ERR");
  assert.equal(h.calls().filter((call) => call === "style check").length, 2);

  h.command("off");
  await h.settle();
  assert.equal(h.status(), "● kolid ──────── 100% · SYNCED · OFF", "off clears the last error count");
  const before = h.calls().length;
  assert.equal(await h.edit(), undefined);
  await h.fire();
  assert.deepEqual(h.calls().slice(before), ["status --coverage --json"]);
  assert.equal(h.emit("before_agent_start", { systemPrompt: ["base"] }), undefined);

  h.command("loud");
  assert.match(h.notices.at(-2)!, /Usage: \/kolid-style \[strict\|warn\|off\]/);
  assert.equal(h.notices.at(-1), "Kolid style: off");
});

test("default mode follows the project's style guide or kolid.json style", (t) => {
  env(t, "XDG_CONFIG_HOME", fixture(t));
  const mode = (cwd: string) => {
    const h = harness(cwd);
    h.command("");
    return h.notices.at(-1);
  };
  assert.equal(mode(fixture(t)), "Kolid style: off");
  assert.equal(mode(styled(fixture(t))), "Kolid style: strict");
  const configured = fixture(t);
  writeFileSync(join(configured, "kolid.json"), JSON.stringify({ version: 1, style: {} }));
  assert.equal(mode(configured), "Kolid style: strict");
});

test("the style guide is injected once, cached by mtime, and never read through a symlink", (t) => {
  env(t, "XDG_CONFIG_HOME", fixture(t));
  const cwd = styled(fixture(t), "first guide\n");
  const guide = join(cwd, ".kolid", "style.md");
  const h = harness(cwd);
  const prompt = (base = ["base"]) =>
    (h.emit("before_agent_start", { systemPrompt: base }) as { systemPrompt: string[] } | undefined)?.systemPrompt;
  const stamp = new Date("2026-01-01T00:00:00Z");

  utimesSync(guide, stamp, stamp);
  const injected = prompt()!;
  assert.equal(injected.length, 2);
  assert.match(injected[1]!, /first guide/);
  assert.equal(prompt(injected), undefined);

  writeFileSync(guide, "second guide\n");
  utimesSync(guide, stamp, stamp);
  assert.match(prompt()![1]!, /first guide/);
  utimesSync(guide, stamp, new Date("2026-01-02T00:00:00Z"));
  assert.match(prompt()![1]!, /second guide/);

  writeFileSync(guide, "x".repeat(32 * 1024 + 1));
  utimesSync(guide, stamp, new Date("2026-01-03T00:00:00Z"));
  assert.equal(prompt(), undefined);
  assert.equal(prompt(), undefined);
  assert.equal(h.notices.length, 1, "an oversized guide is reported once");

  const linked = fixture(t);
  symlinkSync(join(styled(fixture(t)), ".kolid"), join(linked, ".kolid"));
  assert.equal(harness(linked).emit("before_agent_start", { systemPrompt: ["base"] }), undefined);

  const leaky = fixture(t);
  const secret = join(fixture(t), "secret");
  writeFileSync(secret, "token");
  mkdirSync(join(leaky, ".kolid"));
  symlinkSync(secret, join(leaky, ".kolid", "style.md"));
  writeFileSync(join(leaky, "kolid.json"), JSON.stringify({ version: 1, style: {} }));
  assert.equal(harness(leaky).emit("before_agent_start", { systemPrompt: ["base"] }), undefined);
});
