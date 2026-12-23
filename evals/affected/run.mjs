#!/usr/bin/env node
/**
 * Checks test selection against what each test file really executes.
 *
 *   node evals/affected/run.mjs <indexed repo> <coverage dir> [checkout the coverage was taken in]
 *
 * <coverage dir> has one Istanbul `coverage-final.json` per test file, named after the test's path
 * with `/` as `_`. Every function some test executes is treated as edited, one at a time. A test
 * that executes the function but is not selected is a miss.
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { affectedFiles, selectTestFiles } from "../../packages/analyze/dist/index.js";
import { UnifiedReadView } from "../../packages/store/dist/index.js";

const [repo, dir, covered] = process.argv.slice(2);
if (dir === undefined) {
  console.error("usage: run.mjs <indexed repo> <coverage dir>");
  process.exit(1);
}
const root = path.resolve(repo);
const bases = path.join(root, ".git", "kolid", "bases");
const view = new UnifiedReadView(path.join(bases, readdirSync(bases).find((f) => f.endsWith(".db"))));
const texts = new Map();
const read = (file) => {
  if (!texts.has(file)) {
    try {
      texts.set(file, readFileSync(path.join(root, file), "utf8"));
    } catch {
      texts.set(file, undefined);
    }
  }
  return texts.get(file);
};

const origin = path.resolve(covered ?? repo);
const executed = new Map();
const tests = new Set();
for (const name of readdirSync(dir)) {
  const report = JSON.parse(readFileSync(path.join(dir, name), "utf8"));
  const test = name.replace(/\.json$/, "");
  tests.add(test);
  for (const [abs, cov] of Object.entries(report)) {
    const file = path.relative(origin, abs);
    if (file.startsWith("..") || /\.(test|spec)\.|(^|\/)(tests?|__tests__|test-utils)\//.test(file)) continue;
    for (const [id, fn] of Object.entries(cov.fnMap)) {
      if (!(cov.f[id] > 0) || fn.loc.end.line === undefined) continue;
      // Compiled to a function that runs on load, whoever uses the enum.
      if (/^\s*(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\b/.test(read(file)?.split("\n")[fn.loc.start.line - 1] ?? "")) continue;
      const key = `${file}:${Math.min(fn.decl.start.line, fn.loc.start.line)}:${fn.loc.end.line}`;
      (executed.get(key) ?? executed.set(key, new Set()).get(key)).add(test);
    }
  }
}

const functions = [...executed];
/** Take an even sample when there are too many. */
const step = Math.max(1, functions.length / Number(process.env.MAX ?? Infinity));
const sample = functions.filter((_, i) => Math.floor(i / step) !== Math.floor((i - 1) / step));
const reach = new Map();
const id = (file) => file.replaceAll("/", "_");
let runs = 0, missed = 0, missedByFile = 0, selected = 0, byFile = 0, needed = 0, unsafe = 0;
const misses = [];
const excess = [];
const started = Date.now();
for (const [key, needs] of sample) {
  const [file, start, end] = key.split(":");
  // Only the body changes, as in an ordinary edit.
  const chosen = new Set([...selectTestFiles(view, [{ path: file, ranges: [{ start: Number(start), end: Number(end) }] }], { read, isTest: (f) => tests.has(id(f)) })].map(id).filter((t) => tests.has(t)));
  runs++;
  needed += needs.size;
  selected += chosen.size;
  const whole = reach.get(file) ?? new Set([...affectedFiles(view, [file])].map(id).filter((t) => tests.has(t)));
  reach.set(file, whole);
  byFile += whole.size;
  missedByFile += [...needs].filter((t) => !whole.has(t)).length;
  if (process.env.EXCESS) excess.push([chosen.size - needs.size, key, needs.size, chosen.size]);
  const lost = [...needs].filter((t) => !chosen.has(t));
  missed += lost.length;
  if (lost.length > 0) {
    unsafe++;
    misses.push(`${key} misses ${lost.length} of ${needs.size}: ${lost.slice(0, 3).join(", ")}`);
  }
}
view.close();
for (const [d, key, need, got] of excess.sort((a, b) => b[0] - a[0]).filter((_, i) => i % 6 === 0).slice(0, Number(process.env.EXCESS ?? 0))) console.log(`+${d} ${key} needs ${need}, selects ${got}`);
for (const m of misses.slice(0, Number(process.env.SHOW ?? 20))) console.log(m);
console.log(JSON.stringify({
  functions: runs, testFiles: tests.size,
  meanNeeded: +(needed / runs).toFixed(1), meanSelected: +(selected / runs).toFixed(1), meanByFile: +(byFile / runs).toFixed(1),
  testsKept: `${(100 * (1 - missed / needed)).toFixed(2)}%`, testsKeptByFile: `${(100 * (1 - missedByFile / needed)).toFixed(2)}%`, functionsWithAMiss: unsafe, msPerFunction: Math.round((Date.now() - started) / runs),
}));
