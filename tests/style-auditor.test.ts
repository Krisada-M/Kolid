import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { validateKolidConfig } from "../packages/harness/dist/index.js";

const cli = fileURLToPath(new URL("../packages/cli/dist/bin.js", import.meta.url));

function fixture(t: TestContext): string {
  const cwd = mkdtempSync(join(tmpdir(), "kolid-style-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  return cwd;
}

function run(cwd: string, ...args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
}

test("style init adds defaults once and force only refreshes the guide", (t) => {
  const cwd = fixture(t);
  const config = join(cwd, "kolid.json");
  writeFileSync(config, '{"version":1,"domains":{"ts":false},"baseRef":"main"}');
  const init = run(cwd, "style", "init");
  assert.equal(init.status, 0, init.stderr);
  const saved = readFileSync(config, "utf8");
  const data = JSON.parse(saved);
  assert.deepEqual(data.domains, { ts: false });
  assert.equal(data.baseRef, "main");
  assert.equal(data.style.preset, "matt-result-clean");
  const guide = join(cwd, ".kolid", "style.md");
  assert.ok(readFileSync(guide, "utf8").split("\n").length < 45);
  assert.match(readFileSync(guide, "utf8"), /Review & Authoring Guidelines[^\n]*not by SARIF[\s\S]*80 lines/);
  writeFileSync(guide, "Local guidance\n");
  assert.equal(run(cwd, "style", "init").status, 0);
  assert.equal(readFileSync(guide, "utf8"), "Local guidance\n");
  assert.equal(readFileSync(config, "utf8"), saved);
  assert.equal(run(cwd, "style", "init", "--force").status, 0);
  assert.match(readFileSync(guide, "utf8"), /ok: true, value/);
  assert.equal(readFileSync(config, "utf8"), saved);
});

test("style init refuses malformed, conflicted, and symlinked config before writing", (t) => {
  const cwd = fixture(t);
  const config = join(cwd, "kolid.json");
  for (const original of ["{", "<<<<<<< HEAD\n{}\n=======\n{}\n>>>>>>> branch\n"]) {
    writeFileSync(config, original);
    assert.equal(run(cwd, "style", "init").status, 2);
    assert.equal(readFileSync(config, "utf8"), original);
    assert.equal(existsSync(join(cwd, ".kolid")), false);
  }
  const target = join(cwd, "other.json");
  writeFileSync(target, '{"version":1,"domains":{}}');
  const linked = fixture(t);
  symlinkSync(target, join(linked, "kolid.json"));
  assert.equal(run(linked, "style", "init").status, 2);
  assert.equal(existsSync(join(linked, ".kolid")), false);
  assert.equal(readFileSync(target, "utf8"), '{"version":1,"domains":{}}');

  const guideLinked = fixture(t);
  symlinkSync(cwd, join(guideLinked, ".kolid"));
  assert.equal(run(guideLinked, "style", "init", "--force").status, 2);
  assert.equal(existsSync(join(guideLinked, "kolid.json")), false);
  assert.equal(existsSync(join(cwd, "style.md")), false);
});

test("style config accepts valid bounds and rejects invalid nested values", () => {
  assert.equal(validateKolidConfig({ version: 1, domains: {}, style: { constraints: { maxFileLines: 20, maxParams: 4 }, naming: { files: "PascalCase" } } }).valid, true);
  for (const style of [null, { naming: { files: "SCREAMING" } }, { naming: { overrides: [{ glob: "a" }] } }, { constraints: { maxParams: 0 } }, { exports: { allowDefaultExportGlobs: [1] } },
    { constraints: { maxFileLines: 19 } }, { cleanCode: { maxParams: 4 } }]) {
    assert.equal(validateKolidConfig({ version: 1, domains: {}, style }).valid, false, JSON.stringify(style));
  }
});

test("style check reports all six rules and ignores literals, comments, exemptions and generated paths", (t) => {
  const cwd = fixture(t);
  assert.equal(run(cwd, "style", "init").status, 0);
  writeFileSync(join(cwd, "bad-name.ts"), [
    'import { readFileSync } from "fs";', 'export default function f(value: any) {',
    '  console.log(value);', '}', ...Array<string>(498).fill(''),
  ].join("\n"));
  const check = run(cwd, "style", "check", "--fail-on", "warning");
  assert.equal(check.status, 1);
  for (const rule of ["file-naming", "forbid-any", "forbid-default-export", "node-protocol", "no-console-log", "max-file-lines"]) {
    assert.match(check.stderr, new RegExp(`kolid/style-${rule} at bad-name\\.ts`));
  }
  const clean = fixture(t);
  assert.equal(run(clean, "style", "init").status, 0);
  writeFileSync(join(clean, "clean.ts"), [
    '// export default x; console.log(1); let x: any; import "fs";',
    '/* import { x } from "path";', 'export default 1; */',
    'const a = "import x from \'fs\'; console.log(1)";',
    "const b = 'escaped \\' : any';",
    'const c = `multiline', 'export default 1;', 'console.log(1); import "fs";`;',
  ].join("\n"));
  writeFileSync(join(clean, "page.tsx"), "export default 1;");
  mkdirSync(join(clean, "app"));
  writeFileSync(join(clean, "app", "route.ts"), "export default 1;");
  writeFileSync(join(clean, "app", "build.config.ts"), "export default 1;");
  writeFileSync(join(clean, "app", "build.config.local.ts"), "export default 1;");
  writeFileSync(join(clean, "foo.test.ts"), "console.log(1);");
  writeFileSync(join(clean, "bad-name.d.ts"), "declare let x: any;");
  mkdirSync(join(clean, "dist"));
  writeFileSync(join(clean, "dist", "bad-name.ts"), "export default 1;");
  const pass = run(clean, "style", "check", "--fail-on", "warning");
  assert.equal(pass.status, 0, pass.stderr);
  assert.match(pass.stdout, /new=0 /);
});

test("JSX text is not code and does not hide code following the element", (t) => {
  const cwd = fixture(t);
  assert.equal(run(cwd, "style", "init").status, 0);
  writeFileSync(join(cwd, "card.tsx"), [
    "const identity = <T extends object>(value: T) => value;",
    "const alert = <p title={identity({ ok: true }).ok}>Don't type console.log(1)</p>;",
    "console.log(alert);",
  ].join("\n"));
  const check = run(cwd, "style", "check");
  assert.equal(check.status, 1, check.stderr);
  assert.match(check.stdout, /new=1 blocking=1/);
  assert.match(check.stderr, /style-no-console-log/);
});

test("style ignores regex bodies and audits nested template expressions", (t) => {
  const cwd = fixture(t);
  assert.equal(run(cwd, "style", "init").status, 0);
  writeFileSync(join(cwd, "pattern.ts"), [
    'const regex = /["\\/]console.log(1)/;',
    'const ratio = 10 / console.log(2);',
    'const nested = `console.log(3) ${`inner ${console.log(4)}`}`;',
    'if (ratio) /console.log(5)/.test(nested);',
  ].join("\n"));
  const check = run(cwd, "style", "check", "--update-baseline");
  assert.equal(check.status, 1, check.stderr);
  assert.match(check.stdout, /new=2 blocking=2/);
  const baseline = JSON.parse(readFileSync(join(cwd, ".kolid", "baseline.sarif"), "utf8"));
  const lines = baseline.runs[0].results.map((result: {
    locations: [{ physicalLocation: { region: { startLine: number } } }];
  }) => result.locations[0].physicalLocation.region.startLine);
  assert.deepEqual(lines.sort(), [2, 3]);
});

test("style ratchet keeps shifted debt, blocks new findings and shrinks resolved style only", (t) => {
  const cwd = fixture(t);
  assert.equal(run(cwd, "style", "init").status, 0);
  const file = join(cwd, "debt.ts");
  const baseline = join(cwd, "baseline.sarif");
  writeFileSync(baseline, JSON.stringify({ version: "2.1.0", runs: [{
    tool: { driver: { name: "other-check" } }, results: [{ ruleId: "other", message: { text: "Existing" } }],
  }] }));
  writeFileSync(file, "let debt: any;\n");
  run(cwd, "style", "check", "--update-baseline", "--baseline", "baseline.sarif");
  writeFileSync(file, "\n\nlet debt: any;\n");
  const pass = run(cwd, "style", "check", "--ratchet", "--baseline", "baseline.sarif");
  assert.equal(pass.status, 0, pass.stderr);
  assert.match(pass.stdout, /unchanged=1/);
  writeFileSync(file, "let debt: any;\nconsole.log(debt);\n");
  const blocked = run(cwd, "style", "check", "--ratchet", "--baseline", "baseline.sarif");
  assert.equal(blocked.status, 1, blocked.stderr);
  assert.match(blocked.stderr, /style-no-console-log/);
  writeFileSync(file, "let debt: number;\n");
  const shrink = run(cwd, "style", "check", "--ratchet", "--baseline", "baseline.sarif");
  assert.equal(shrink.status, 0, shrink.stderr);
  assert.match(shrink.stdout, /shrunk=1/);
  assert.match(readFileSync(baseline, "utf8"), /other-check/);
  assert.doesNotMatch(readFileSync(baseline, "utf8"), /kolid-style/);
});

test("check ratchet preserves SARIF runs that were not evaluated", (t) => {
  const cwd = fixture(t);
  assert.equal(run(cwd, "style", "init").status, 0);
  const file = join(cwd, "debt.ts");
  const baseline = join(cwd, "baseline.sarif");
  writeFileSync(baseline, JSON.stringify({ version: "2.1.0", runs: [{
    tool: { driver: { name: "external-linter" } },
    results: [{ ruleId: "existing", message: { text: "External debt" } }],
  }] }));
  writeFileSync(file, "let debt: any;\n");
  run(cwd, "check", "--update-baseline", "--baseline", "baseline.sarif");
  assert.match(readFileSync(baseline, "utf8"), /external-linter/);
  writeFileSync(file, "let debt: number;\n");
  const result = run(cwd, "check", "--ratchet", "--baseline", "baseline.sarif");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /shrunk=1/);
  const saved = readFileSync(baseline, "utf8");
  assert.match(saved, /external-linter/);
  assert.doesNotMatch(saved, /kolid-style/);
});

test("check and style exit 2 with a one-line message when kolid.json breaks the schema", (t) => {
  const cwd = fixture(t);
  writeFileSync(join(cwd, "kolid.json"), '{"version":1,"domains":{},"myTeamKey":true}');
  for (const [command, args] of [["check", ["check"]], ["style", ["style", "check"]]] as const) {
    const result = run(cwd, ...args);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, new RegExp(`^kolid ${command}: .*Unknown property "myTeamKey"\\n$`));
  }
});

test("style check skips files ignored by Git", (t) => {
  const cwd = fixture(t);
  assert.equal(spawnSync("git", ["init", "-q"], { cwd }).status, 0);
  assert.equal(run(cwd, "style", "init").status, 0);
  writeFileSync(join(cwd, ".gitignore"), "build/\n");
  mkdirSync(join(cwd, "build"));
  writeFileSync(join(cwd, "build", "out.ts"), "let ignored: any;\n");
  writeFileSync(join(cwd, "kept.ts"), "let kept: any;\n");
  const check = run(cwd, "style", "check");
  assert.equal(check.status, 1, check.stderr);
  assert.match(check.stderr, /style-forbid-any at kept\.ts/);
  assert.doesNotMatch(check.stderr, /build\/out\.ts/);
});

test("check audits configured style unless explicit SARIF inputs are supplied", (t) => {
  const cwd = fixture(t);
  const file = join(cwd, "debt.ts");
  writeFileSync(file, "let debt: any;\n");
  assert.equal(run(cwd, "check").status, 0);
  assert.equal(run(cwd, "style", "init").status, 0);
  const check = run(cwd, "check");
  assert.equal(check.status, 1);
  assert.match(check.stderr, /style-forbid-any/);
  writeFileSync(join(cwd, "empty.sarif"), '{"version":"2.1.0","runs":[]}');
  const explicit = run(cwd, "check", "--input", "empty.sarif");
  assert.equal(explicit.status, 0, explicit.stderr);
});
