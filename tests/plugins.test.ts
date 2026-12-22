import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import kolidStatusExtension, { formatKolidStatus } from "../extensions/kolid/index.ts";
import { createDefaultDomainRegistry } from "../packages/cli/dist/commands/index-cmd.js";
import { validateKolidConfig } from "../packages/harness/dist/index.js";

const cli = fileURLToPath(new URL("../packages/cli/dist/bin.js", import.meta.url));
const skillIds = ["kolid", "kolid-slice", "kolid-build", "kolid-review", "kolid-qa"];

function fixture(t: TestContext): string {
  const cwd = mkdtempSync(join(tmpdir(), "kolid-plugins-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  return cwd;
}

function run(cwd: string, args: string[], allowEnv = false, home?: string) {
  const env = { ...process.env };
  if (home !== undefined) env["HOME"] = home;
  if (allowEnv) env["KOLID_ALLOW_PLUGINS"] = "1";
  else delete env["KOLID_ALLOW_PLUGINS"];
  return spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: "utf8" });
}

function writeConfig(cwd: string, plugins: unknown[]) {
  writeFileSync(join(cwd, "kolid.json"), JSON.stringify({ version: 1, domains: {}, plugins }));
}

test("checker plugins execute only with explicit trust and never with SARIF inputs", (t) => {
  const cwd = fixture(t);
  writeConfig(cwd, [
    { id: "custom", type: "checker", module: "checker.mjs" },
    { id: "disabled", type: "checker", module: "disabled.mjs", enabled: false },
  ]);
  writeFileSync(join(cwd, "sample.ts"), "export const sample = 1;\n");
  writeFileSync(join(cwd, "checker.mjs"), `
export default async function check({ files }) {
  if (!files.includes('sample.ts')) throw new Error('Project file missing');
  return { version: '2.1.0', runs: [{
    tool: { driver: { name: 'fixture-checker' } },
    results: [{ ruleId: 'fixture-rule', level: 'error', message: { text: 'Fixture finding' } }],
  }] };
}
`);
  const untrusted = run(cwd, ["check"]);
  assert.equal(untrusted.status, 0, untrusted.stderr);
  assert.doesNotMatch(untrusted.stderr, /fixture-rule/);
  for (const flags of [
    ["--baseline", "--allow-plugins"],
    ["--fail-on", "--allow-plugins"],
    ["--baseline", "existing.sarif", "--baseline", "--allow-plugins"],
    ["--", "--allow-plugins"],
  ]) {
    const value = run(cwd, ["check", ...flags]);
    assert.equal(value.status, 0, value.stderr);
    assert.doesNotMatch(value.stderr, /fixture-rule/);
  }
  for (const [args, env] of [[['check', '--allow-plugins'], false], [['check'], true]] as const) {
    const trusted = run(cwd, [...args], env);
    assert.equal(trusted.status, 1, trusted.stderr);
    assert.match(trusted.stderr, /fixture-rule/);
  }
  const update = run(cwd, ["check", "--allow-plugins", "--update-baseline"]);
  assert.match(update.stderr, /fixture-rule/);
  const baseline = join(cwd, ".kolid", "baseline.sarif");
  const saved = readFileSync(baseline, "utf8");
  assert.equal(run(cwd, ["check", "--ratchet"]).status, 0);
  assert.equal(readFileSync(baseline, "utf8"), saved);
  assert.equal(run(cwd, ["check", "--ratchet", "--allow-plugins"]).status, 0);
  writeConfig(cwd, [{ id: "custom", type: "checker", module: "checker.mjs", enabled: false }]);
  assert.equal(run(cwd, ["check", "--ratchet", "--allow-plugins"]).status, 0);
  assert.equal(readFileSync(baseline, "utf8"), saved);
  writeConfig(cwd, [{ id: "custom", type: "checker", module: "checker.mjs" }]);
  writeFileSync(join(cwd, "empty.sarif"), '{"version":"2.1.0","runs":[]}');
  const explicit = run(cwd, ["check", "--input", "empty.sarif", "--allow-plugins"]);
  assert.equal(explicit.status, 0, explicit.stderr);
  writeFileSync(join(cwd, "checker.mjs"), "export const check = () => ({ version: '2.1.0', runs: [] });");
  const clean = run(cwd, ["check", "--ratchet", "--allow-plugins"]);
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /shrunk=1/);
  assert.doesNotMatch(readFileSync(baseline, "utf8"), /fixture-rule/);
});

test("domain plugins use the registry only when trusted", async (t) => {
  const cwd = fixture(t);
  writeConfig(cwd, [{ id: "demo", type: "domain", module: "domain.mjs" }]);
  writeFileSync(join(cwd, "domain.mjs"), `
export default {
  id: 'demo', extensions: ['.demo'],
  canHandle(file) { return file.endsWith('.demo'); },
  extract(ctx) {
    return { relativePath: ctx.relativePath, domainId: 'demo', parseStatus: 'ok',
      nodes: [{ symbolUri: 'demo://sample', name: 'sample', kind: 'fixture',
        startLine: 1, endLine: 1, provenance: 'ast_syntax', confidence: 1 }],
      edges: [], unresolvedRefs: [], objectMembers: [] };
  },
};
`);
  const ctx = { repoRoot: cwd, relativePath: "sample.demo", sourceText: "sample", sizeBytes: 6 };
  const isolated = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { createDefaultDomainRegistry } from ${JSON.stringify(new URL("../packages/cli/dist/commands/index-cmd.js", import.meta.url).href)};
    const registry = await createDefaultDomainRegistry({ cwd: process.cwd() });
    if (registry.getLoadedProviderIds().includes('demo')) process.exitCode = 1;
  `], { cwd, env: { ...process.env, KOLID_ALLOW_PLUGINS: "0" }, encoding: "utf8" });
  assert.equal(isolated.status, 0, isolated.stderr);
  const registry = await createDefaultDomainRegistry({ cwd, allowPlugins: true });
  assert.equal((await registry.extractFile(ctx))?.nodes[0]?.symbolUri, "demo://sample");
});

test("domain plugin stores stay separate after trust or module changes", (t) => {
  const cwd = fixture(t);
  const config = [{ id: "demo", type: "domain", module: "domain.mjs" }];
  writeConfig(cwd, config);
  writeFileSync(join(cwd, "work.demo"), "sample\n");
  writeFileSync(join(cwd, "regular.ts"), "export function regular() {}");
  const modulePath = join(cwd, "domain.mjs");
  const provider = (name: string) => `export default {
    id: 'demo', extensions: ['.demo'], canHandle: (file) => file.endsWith('.demo'),
    extract: (ctx) => ({
      relativePath: ctx.relativePath, domainId: 'demo', parseStatus: 'ok',
      nodes: [{ symbolUri: 'demo://${name}', name: '${name}', kind: 'fixture',
        startLine: 1, endLine: 1, provenance: 'ast_syntax', confidence: 1 }],
      edges: [], unresolvedRefs: [], objectMembers: [],
    }),
  };`;
  writeFileSync(modulePath, provider("FirstSymbol"));
  for (const flags of [[], ["--allow-plugins"]]) {
    const index = run(cwd, ["index", "--no-progress", ...flags]);
    assert.equal(index.status, 0, index.stderr);
  }
  const impact = (name: string, ...flags: string[]) => {
    const result = run(cwd, ["impact", name, ...flags]);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  assert.match(impact("FirstSymbol", "--allow-plugins"), /Target: demo:\/\/FirstSymbol/);
  assert.doesNotMatch(impact("FirstSymbol"), /Target: demo:\/\/FirstSymbol/);
  writeFileSync(modulePath, provider("SecondSymbol"));
  const missing = run(cwd, ["impact", "FirstSymbol", "--allow-plugins"]);
  assert.equal(missing.status, 1, missing.stderr);
  assert.match(missing.stderr, /Run 'kolid index --allow-plugins' first/);
  const rebuild = run(cwd, ["index", "--no-progress", "--allow-plugins"]);
  assert.equal(rebuild.status, 0, rebuild.stderr);
  assert.match(impact("SecondSymbol", "--allow-plugins"), /Target: demo:\/\/SecondSymbol/);
  assert.doesNotMatch(impact("FirstSymbol", "--allow-plugins"), /Target: demo:\/\/FirstSymbol/);
  writeConfig(cwd, [{ ...config[0], enabled: false }]);
  assert.doesNotMatch(impact("SecondSymbol", "--allow-plugins"), /Target: demo:\/\/SecondSymbol/);
});

test("shipped schema exposes style, Go, and repository-relative plugin modules", () => {
  const schema = JSON.parse(readFileSync(new URL("../kolid.schema.json", import.meta.url), "utf8"));
  assert.equal(schema.properties.style.properties.constraints.properties.maxFileLines.minimum, 20);
  assert.equal(schema.properties.domains.properties.go.type, "boolean");
  const modulePattern = new RegExp(schema.properties.plugins.items.properties.module.pattern);
  assert.equal(modulePattern.test("tools/check.mjs"), true);
  for (const path of ["../outside.mjs", "/outside.mjs", "C:\\outside.mjs", "dir\\..\\outside.mjs"]) {
    assert.equal(modulePattern.test(path), false, path);
  }
});

test("plugin modules reject traversal and symlinks outside the repository", async (t) => {
  const cwd = fixture(t);
  for (const module of ["../outside.mjs", "mod/../outside.mjs", "/outside.mjs", "C:\\outside.mjs", "..\\outside.mjs"]) {
    const validation = validateKolidConfig({ version: 1, domains: {}, plugins: [{ id: "unsafe", type: "domain", module }] });
    assert.equal(validation.valid, false, module);
  }
  const outside = join(fixture(t), "outside.mjs");
  writeFileSync(outside, 'throw new Error("OUTSIDE_MODULE_EXECUTED");');
  symlinkSync(outside, join(cwd, "linked.mjs"));
  writeConfig(cwd, [{ id: "unsafe", type: "domain", module: "linked.mjs" }]);
  await assert.rejects(createDefaultDomainRegistry({ cwd, allowPlugins: true }), /outside|escape/i);
  writeConfig(cwd, [{ id: "unsafe", type: "checker", module: "linked.mjs" }]);
  const check = run(cwd, ["check", "--allow-plugins"]);
  assert.equal(check.status, 1, check.stderr);
  assert.match(check.stderr, /outside|escape/i);
  assert.doesNotMatch(check.stderr, /OUTSIDE_MODULE_EXECUTED/);
});

test("checker plugins reject malformed SARIF rather than treating it as clean", (t) => {
  const cwd = fixture(t);
  writeConfig(cwd, [{ id: "broken", type: "checker", module: "checker.mjs" }]);
  writeFileSync(join(cwd, "checker.mjs"), "export const check = () => ({ version: '2.1.0', runs: [null] });");
  const check = run(cwd, ["check", "--allow-plugins", "--update-baseline"]);
  assert.equal(check.status, 1);
  assert.match(check.stderr, /SARIF/);
  assert.equal(existsSync(join(cwd, ".kolid", "baseline.sarif")), false);
});

test("hooks fail closed when their repository config is unsafe", (t) => {
  const cwd = fixture(t);
  const target = join(fixture(t), "config.json");
  writeFileSync(target, '{"version":1,"domains":{}}');
  symlinkSync(target, join(cwd, "kolid.json"));
  const pre = spawnSync(process.execPath, [cli, "hook", "pre-tool"], {
    cwd,
    encoding: "utf8",
    input: '{"tool_name":"Edit","tool_input":{"file_path":"ordinary.ts"}}',
  });
  assert.equal(pre.status, 2, pre.stderr);
  assert.match(pre.stderr, /symlink/i);
  const stop = run(cwd, ["hook", "stop"]);
  assert.equal(stop.status, 2, stop.stderr);
  assert.match(stop.stderr, /symlink/i);
});

test("repository sarif.tools commands run only behind the plugin trust gate", (t) => {
  const cwd = fixture(t);
  const marker = join(cwd, "tool-ran");
  const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
    `require("fs").writeFileSync(${JSON.stringify(marker)}, "1"); process.stdout.write('{"version":"2.1.0","runs":[]}')`,
  )}`;
  writeFileSync(join(cwd, "kolid.json"), JSON.stringify({
    version: 1, domains: {}, sarif: { tools: [{ name: "repo-tool", command }] },
  }));
  for (const args of [["hook", "stop"], ["check"]]) {
    const untrusted = run(cwd, args);
    assert.equal(untrusted.status, 0, untrusted.stderr);
    assert.match(untrusted.stderr, /skipped 1 sarif\.tools/);
    assert.equal(existsSync(marker), false, args.join(" "));
  }
  const trusted = run(cwd, ["hook", "stop"], true);
  assert.equal(trusted.status, 0, trusted.stderr);
  assert.equal(existsSync(marker), true);
});

const sync = ["plugin", "sync", "--target", "all", "--scope", "project"];

test("plugin sync links the omp status extension, honors dry-run, and never replaces a real directory", (t) => {
  for (const scope of ["global", "project"]) {
    const cwd = fixture(t);
    const home = fixture(t);
    const link = join(scope === "global" ? join(home, ".omp", "agent") : join(cwd, ".omp"), "extensions", "kolid");
    const args = ["plugin", "sync", "--target", "all", "--scope", scope];
    const list = () => run(cwd, ["plugin", "list", "--scope", scope], false, home).stdout;

    const dry = run(cwd, [...args, "--dry-run"], false, home);
    assert.equal(dry.status, 0, dry.stderr);
    assert.ok(dry.stdout.includes(`[dry-run] omp extension -> ${link}\n`), dry.stdout);
    assert.doesNotMatch(dry.stdout, /agy extension/);
    assert.equal(existsSync(link), false);
    assert.match(list(), /omp .*extension missing/);

    const real = run(cwd, args, false, home);
    assert.equal(real.status, 0, real.stderr);
    assert.equal(lstatSync(link).isSymbolicLink(), true);
    assert.equal(existsSync(join(link, "index.ts")), true);
    assert.match(list(), /omp .*extension linked/);

    unlinkSync(link);
    mkdirSync(link);
    writeFileSync(join(link, "index.ts"), "My local extension\n");
    const again = run(cwd, args, false, home);
    assert.equal(again.status, 0, again.stderr);
    assert.equal(lstatSync(link).isSymbolicLink(), false);
    assert.equal(readFileSync(join(link, "index.ts"), "utf8"), "My local extension\n");
    assert.match(list(), /omp .*extension local/);
  }
});

const plainTheme = { fg: (_color: string, text: string) => text };

test("status line never claims SYNCED without a sync diagnosis", () => {
  const coverage = { supportedCoveragePct: 100, totalIndexedFiles: 123 };
  const line = (report: unknown) => formatKolidStatus(report, plainTheme);
  assert.equal(line({ indexed: false }), "○ ❖ kolid: OFF");
  assert.equal(line({ coverage, worktreeSync: { state: "in-sync", dirtyCount: 0 } }), "● ❖ kolid: 100% · 123f · SYNCED");
  assert.equal(line({ coverage, worktreeSync: { state: "drift-detected", dirtyCount: 3 } }), "◐ ❖ kolid: 100% · Δ3 · DRIFT");
  for (const unknown of [undefined, null, "text", {}, { coverage }]) assert.equal(line(unknown), "○ ❖ kolid: IDLE");
});

test("status refresh coalesces events, never overlaps, stops on shutdown, and tolerates a missing CLI", async (t) => {
  const cwd = fixture(t);
  const bin = fixture(t);
  writeFileSync(join(bin, "kolid"), `#!${process.execPath}
const worktreeSync = require("node:fs").existsSync("drift") ? { state: "drift-detected", dirtyCount: 2 } : { state: "in-sync", dirtyCount: 0 };
console.log(JSON.stringify({ coverage: { supportedCoveragePct: 100, totalIndexedFiles: 1 }, worktreeSync }));
`);
  chmodSync(join(bin, "kolid"), 0o755);
  const path = process.env["PATH"];
  t.after(() => { process.env["PATH"] = path; });
  process.env["PATH"] = bin;

  // Debounce timers are injected through ctx, so the test fires them by hand instead of waiting.
  const timers = new Set<() => void>();
  const statuses: (string | undefined)[] = [];
  const published = new EventEmitter();
  const ctx = {
    cwd,
    hasUI: true,
    ui: {
      theme: plainTheme,
      setStatus: (_key: string, text: string | undefined) => {
        statuses.push(text);
        published.emit("status");
      },
    },
    setTimeout: (fn: () => void) => {
      timers.add(fn);
      return fn;
    },
    clearTimer: (timer: unknown) => timers.delete(timer as () => void),
  };
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  kolidStatusExtension({ on: (name, handler) => handlers.set(name, handler as (event: unknown, ctx: unknown) => unknown) });
  const emit = (name: string, toolName?: string, context: unknown = ctx) => handlers.get(name)!({ toolName }, context);
  const fire = () => {
    assert.equal(timers.size, 1, "exactly one debounced refresh is queued");
    const [timer] = timers;
    timers.clear();
    const next = once(published, "status");
    timer!();
    return next;
  };

  emit("session_start", undefined, { ...ctx, hasUI: false });
  emit("tool_execution_end", "read");
  assert.equal(timers.size, 0);

  emit("session_start");
  emit("tool_execution_end", "edit");
  emit("tool_execution_end", "bash");
  const first = fire();
  emit("tool_execution_end", "write");
  emit("tool_execution_end", "write");
  assert.equal(timers.size, 0, "nothing is queued while a status call is in flight");
  await first;
  await fire();
  assert.deepEqual(statuses, ["● ❖ kolid: 100% · 1f · SYNCED", "● ❖ kolid: 100% · 1f · SYNCED"]);

  emit("tool_execution_end", "edit");
  void fire();
  emit("session_shutdown");
  // Node reports an aborted execFile before the next event-loop turn completes.
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.equal(statuses.length, 2);

  const other = fixture(t);
  writeFileSync(join(other, "drift"), "");
  emit("session_start");
  void fire();
  emit("session_switch", undefined, { ...ctx, cwd: other });
  assert.equal(statuses.at(-1), undefined, "the previous repository's status is cleared");
  await fire();
  assert.deepEqual(statuses.slice(2), [undefined, "◐ ❖ kolid: 100% · Δ2 · DRIFT"]);

  process.env["PATH"] = cwd;
  emit("session_start");
  await fire();
  assert.equal(statuses.at(-1), "○ ❖ kolid: IDLE");
});

test("project sync dry-run writes nothing and real sync preserves existing user data", (t) => {
  const cwd = fixture(t);
  const dry = run(cwd, [...sync, "--dry-run"]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /\.omp/);
  assert.match(dry.stdout, /\.agents/);
  for (const name of [".omp", ".agents", ".mcp.json"]) assert.equal(existsSync(join(cwd, name)), false);

  const config = join(cwd, ".mcp.json");
  const custom = { command: "existing-mcp" };
  writeFileSync(config, JSON.stringify({ tools: { approvalMode: "write" }, mcpServers: { custom } }));
  const real = run(cwd, sync);
  assert.equal(real.status, 0, real.stderr);
  for (const target of [".omp", ".agents"]) {
    for (const skill of skillIds) {
      const link = join(cwd, target, "skills", skill);
      assert.equal(lstatSync(link).isSymbolicLink(), true);
      assert.equal(existsSync(join(link, "SKILL.md")), true);
    }
  }
  const before = readFileSync(config, "utf8");
  assert.deepEqual(JSON.parse(before), {
    tools: { approvalMode: "write" },
    mcpServers: { custom, kolid: { type: "stdio", command: "kolid", args: ["mcp"] } },
  });
  assert.deepEqual(JSON.parse(readFileSync(join(cwd, ".agents", "mcp_config.json"), "utf8")), { mcpServers: { kolid: { command: "kolid", args: ["mcp"] } } });
  assert.equal(run(cwd, sync).status, 0);
  assert.equal(readFileSync(config, "utf8"), before);
  writeConfig(cwd, [{ id: "fixture", type: "checker", module: "fixture.mjs", enabled: false }]);
  const list = run(cwd, ["plugin", "list", "--scope", "project"]);
  assert.equal(list.status, 0, list.stderr);
  for (const value of [/fixture/, /disabled/, /omp/, /agy/, /MCP/i]) assert.match(list.stdout, value);
  const setup = run(cwd, ["setup", "omp", "--project", "--http", "3847"]);
  assert.equal(setup.status, 0, setup.stderr);
  assert.equal(lstatSync(join(cwd, ".omp", "skills", "kolid")).isSymbolicLink(), true);
  assert.deepEqual(JSON.parse(readFileSync(config, "utf8")).mcpServers.kolid, {
    type: "http", url: "http://127.0.0.1:3847/mcp",
  });
});

test("plugin sync keeps any existing kolid MCP entry unless --force-mcp is passed", (t) => {
  const cwd = fixture(t);
  const config = join(cwd, ".mcp.json");
  const setup = run(cwd, ["setup", "omp", "--project", "--http", "3847"]);
  assert.equal(setup.status, 0, setup.stderr);
  const httpConfig = readFileSync(config, "utf8");
  const ompSync = ["plugin", "sync", "--target", "omp", "--scope", "project"];
  const kept = run(cwd, ompSync);
  assert.equal(kept.status, 0, kept.stderr);
  assert.match(kept.stdout, /MCP: existing entry kept/);
  assert.equal(readFileSync(config, "utf8"), httpConfig);

  const custom = { command: "kolid", args: ["mcp"], env: { KOLID_TRACE: "1" } };
  writeFileSync(config, JSON.stringify({ mcpServers: { kolid: custom } }));
  const customConfig = readFileSync(config, "utf8");
  for (const flags of [[], ["--dry-run", "--force-mcp"]]) {
    assert.equal(run(cwd, [...ompSync, ...flags]).status, 0);
    assert.equal(readFileSync(config, "utf8"), customConfig);
  }
  const forced = run(cwd, [...ompSync, "--force-mcp"]);
  assert.equal(forced.status, 0, forced.stderr);
  assert.deepEqual(JSON.parse(readFileSync(config, "utf8")).mcpServers.kolid, {
    type: "stdio", command: "kolid", args: ["mcp"],
  });
});

test("platform list refuses to read MCP config through symlinked ancestors", (t) => {
  const cwd = fixture(t);
  const unrelated = fixture(t);
  writeFileSync(join(unrelated, "mcp_config.json"), "{}");
  symlinkSync(unrelated, join(cwd, ".agents"));
  const list = run(cwd, ["plugin", "list", "--target", "agy", "--scope", "project"]);
  assert.equal(list.status, 1, list.stderr);
  assert.match(list.stderr, /symlink/i);
});

test("a later MCP write failure restores original config and approval mode", (t) => {
  const cwd = fixture(t);
  const config = join(cwd, ".mcp.json");
  const original = '{ "tools": { "approvalMode": "write" }, "mcpServers": {} }\n';
  writeFileSync(config, original);
  const skillRoot = join(cwd, ".omp", "skills");
  mkdirSync(skillRoot, { recursive: true });
  const stale = join(skillRoot, "kolid");
  const concurrent = join(skillRoot, "kolid-qa");
  symlinkSync("previous", stale);
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import fs from 'node:fs';
    import { basename } from 'node:path';
    import { runPluginCommand } from ${JSON.stringify(new URL("../packages/cli/dist/commands/plugin.js", import.meta.url).href)};
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (basename(String(to)) === 'mcp_config.json') {
        fs.unlinkSync(${JSON.stringify(concurrent)});
        fs.symlinkSync('later-user-change', ${JSON.stringify(concurrent)}, 'dir');
        throw new Error('simulated second config write failure');
      }
      return rename(from, to);
    };
    process.exitCode = runPluginCommand(${JSON.stringify(sync.slice(1))});
  `], { cwd, encoding: "utf8" });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /simulated second config write failure/);
  assert.equal(readFileSync(config, "utf8"), original);
  assert.equal(existsSync(join(cwd, ".agents", "mcp_config.json")), false);
  assert.equal(readlinkSync(stale), "previous");
  assert.equal(readlinkSync(concurrent), "later-user-change");
  assert.equal(existsSync(join(skillRoot, "kolid-build")), false);
  assert.equal(existsSync(join(cwd, ".omp", "extensions", "kolid")), false);
  assert.equal(existsSync(join(cwd, ".agents", "skills", "kolid")), false);
});

test("project sync repairs symlinks, keeps real skill directories, and aborts all writes on unsafe config", (t) => {
  const cwd = fixture(t);
  const skills = join(cwd, ".omp", "skills");
  const localSkill = join(skills, "kolid");
  mkdirSync(localSkill, { recursive: true });
  writeFileSync(join(localSkill, "SKILL.md"), "My local skill\n");
  const staleLink = join(skills, "kolid-qa");
  symlinkSync("missing", staleLink);
  mkdirSync(join(cwd, ".agents"));
  const agy = join(cwd, ".agents", "mcp_config.json");
  writeFileSync(agy, "{");
  const refused = run(cwd, sync);
  assert.equal(refused.status, 1, refused.stderr);
  assert.equal(readFileSync(agy, "utf8"), "{");
  assert.equal(readlinkSync(staleLink), "missing");
  assert.equal(existsSync(join(cwd, ".mcp.json")), false);
  writeFileSync(agy, "{}");

  const elsewhere = join(fixture(t), "user.json");
  writeFileSync(elsewhere, "{}");
  const first = join(cwd, ".mcp.json");
  symlinkSync(elsewhere, first);
  assert.equal(run(cwd, sync).status, 1);
  assert.equal(readFileSync(elsewhere, "utf8"), "{}");
  assert.equal(readlinkSync(staleLink), "missing");
  return rm(first).then(() => {
    const applied = run(cwd, sync);
    assert.equal(applied.status, 0, applied.stderr);
    assert.equal(readFileSync(join(localSkill, "SKILL.md"), "utf8"), "My local skill\n");
    assert.equal(lstatSync(staleLink).isSymbolicLink(), true);
    assert.equal(existsSync(join(staleLink, "SKILL.md")), true);
  });
});
