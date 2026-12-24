import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { findWeakenings, type FileChange } from "../packages/cli/dist/commands/standards.js";

const change = (path: string, before: string, after: string): FileChange => ({ path, before, after, isTest: /test/.test(path) });
const rules = (...changes: FileChange[]) => findWeakenings(changes).map((w) => `${w.rule}:${w.line}`);

describe("Weakened standards", () => {
  const test = 'it("adds", () => {\n  expect(add(1, 2)).toBe(3);\n  expect(add(0, 0)).toBe(0);\n});\n';

  it("sees tests that are switched off, removed, or check less", () => {
    assert.deepEqual(rules(change("a.test.ts", test, test.replace("it(", "it.skip("))), ["skipped-test:1"]);
    assert.deepEqual(rules(change("a.test.ts", test, test.replace("  expect(add(0, 0)).toBe(0);\n", ""))), ["fewer-assertions:1"]);
    assert.deepEqual(rules(change("a.test.ts", test, "")), ["removed-test:1"]);
    assert.deepEqual(rules(change("a_test.go", "func TestA(t *testing.T) {\n\tt.Fatal(1)\n}\n", "func TestA(t *testing.T) {\n\tt.Skip()\n}\n")), ["skipped-test:2", "fewer-assertions:1"]);
    assert.deepEqual(rules(change("test_a.py", "def test_a():\n    assert f() == 1\n", "@pytest.mark.skip\ndef test_a():\n    assert f() == 1\n")), ["skipped-test:1"]);
  });

  it("sees silenced checks and swallowed errors in several languages", () => {
    const added = (path: string, code: string) => rules(change(path, "x\n", `x\n${code}\n`));
    for (const [path, code] of [
      ["a.ts", "// @ts-ignore"], ["a.ts", "/* eslint-disable no-console */"], ["a.py", "x = f()  # type: ignore[arg-type]"],
      ["a.go", "f() //nolint:errcheck"], ["a.rs", "#[allow(dead_code)]"],
    ] as const) assert.deepEqual(added(path, code), ["suppressed-check:2"], code);
    for (const [path, code] of [
      ["a.ts", "try { f(); } catch (e) {}"], ["a.ts", "f().catch(() => {});"], ["a.go", "\t_ = err"],
    ] as const) assert.deepEqual(added(path, code), ["swallowed-error:2"], code);
    assert.deepEqual(added("a.py", "try:\n    f()\nexcept Exception:\n    pass"), ["swallowed-error:4"]);
  });

  it("leaves ordinary work alone", () => {
    assert.deepEqual(rules(change("a.test.ts", test, `${test}it("more", () => { expect(1).toBe(1); });\n`)), []);
    // Moved to another file.
    assert.deepEqual(rules(change("a.test.ts", test, ""), change("b.test.ts", "", test)), []);
    assert.deepEqual(rules(change("a.ts", "// @ts-ignore\nf();\n", ""), change("b.ts", "", "g();\n// @ts-ignore\nf();\n")), []);
    // Skipped only where it cannot run.
    assert.deepEqual(rules(change("a.test.ts", test, `test.skip(!hasNetwork, "offline");\n${test}`)), []);
    // Renamed, says why, a word in a string, and a catch that does something.
    assert.deepEqual(rules(change("a.test.ts", test, test.replace("adds", "sums"))), []);
    assert.deepEqual(rules(change("a.go", "", "q() //nolint:gosec // the query is a constant\n")), []);
    assert.deepEqual(rules(change("a.ts", "", 'const s = "// @ts-ignore";\ntry { f(); } catch { return 1; }\n')), []);
  });
});
