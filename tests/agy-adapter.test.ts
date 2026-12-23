import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../integrations/agy/scripts/adapter.mjs", import.meta.url));
const cli = fileURLToPath(new URL("../packages/cli/dist/bin.js", import.meta.url));

test("global agy adapter checks each configured Git workspace without crossing repo boundaries", (t) => {
  const temp = mkdtempSync(join(tmpdir(), "kolid-agy-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const bin = join(temp, "bin");
  mkdirSync(bin);
  symlinkSync(cli, join(bin, "kolid"));
  const env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, XDG_CACHE_HOME: join(temp, "cache") };
  const config = JSON.stringify({ version: 1, domains: { ts: true }, style: { exports: { forbidDefaultExport: true } } });
  const repo = (name: string) => {
    const cwd = join(temp, name);
    mkdirSync(join(cwd, "src"), { recursive: true });
    assert.equal(spawnSync("git", ["init", "-q"], { cwd }).status, 0);
    writeFileSync(join(cwd, "src", "bad.ts"), "export default 2;\n");
    writeFileSync(join(cwd, "src", "good.ts"), "export const good = 1;\n");
    return cwd;
  };
  const first = repo("first");
  const second = repo("second");
  const skipped = repo("no-config");
  for (const cwd of [first, second]) writeFileSync(join(cwd, "kolid.json"), config);
  const invoke = (mode: string, state: object, projectDir = "") => {
    const result = spawnSync(process.execPath, [script, mode], {
      cwd: temp, env: { ...env, CLAUDE_PROJECT_DIR: projectDir }, encoding: "utf8", input: JSON.stringify(state),
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const edit = (cwd: string, workspace: string, file: string) => ({
    cwd, workspacePaths: [workspace], result: "Edited", toolCall: { name: "edit_file", args: { Path: file } },
  });
  for (const cwd of [first, second]) {
    assert.match(invoke("style", edit(join(cwd, "src"), cwd, "bad.ts")), /kolid-style.*src\/bad\.ts/);
    assert.match(invoke("status", { cwd }), /^kolid · (IDLE|\d+% COVERED)/);
  }
  assert.equal(invoke("style", edit(first, first, "src/good.ts")), "{}");
  assert.equal(invoke("style", edit(first, second, "src/bad.ts")), "{}");
  assert.equal(invoke("style", edit(first, first, join(second, "src", "bad.ts"))), "{}");
  assert.equal(invoke("style", edit(skipped, skipped, "src/bad.ts")), "{}");
  assert.equal(invoke("status", { cwd: skipped }), "");
  symlinkSync(join(first, "kolid.json"), join(skipped, "kolid.json"));
  assert.equal(invoke("status", { cwd: skipped }), "");
  const baseline = join(first, ".kolid", "baseline.sarif");
  const recorded = spawnSync(process.execPath, [cli, "style", "check", "--update-baseline"], { cwd: first, env });
  assert.equal(recorded.status, 1);
  const before = readFileSync(baseline);
  writeFileSync(join(first, "src", "bad.ts"), "export const fixed = 2;\n");
  assert.equal(invoke("style", edit(first, first, "src/bad.ts")), "{}");
  assert(readFileSync(baseline).equals(before), "style hook must not shrink the baseline");
  assert.equal(invoke("style", { ...edit(second, second, "src/bad.ts"), result: undefined }), "{}");

  const stop = { cwd: second, workspacePaths: [second], fullyIdle: true, executionNum: 0, terminationReason: "NO_TOOL_CALL" };
  assert.equal(JSON.parse(invoke("stop", stop, first)).decision, "continue");
  assert.equal(JSON.parse(invoke("stop", { ...stop, continuationActive: true })).decision, "allow");
  writeFileSync(join(second, "src", "bad.ts"), "export const fixed = 2;\n");
  assert.equal(JSON.parse(invoke("stop", stop)).decision, "allow");
});
