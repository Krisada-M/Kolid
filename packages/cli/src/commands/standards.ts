import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { KolidConfig } from "@kolid/harness";
import { globToRegExp } from "@kolid/harness/policy";
import type { SarifLog, SarifResult } from "@kolid/sarif";
import type { ResolvedWorktreeStorePaths } from "./graph-paths.js";
import { DEFAULT_TEST_GLOBS, fingerprint } from "./proof-state.js";

/** What a change did to a file. */
export interface FileChange {
  path: string;
  before: string;
  after: string;
  isTest: boolean;
}

export interface Weakening {
  rule: "suppressed-check" | "skipped-test" | "swallowed-error" | "fewer-assertions" | "removed-test";
  path: string;
  line: number;
  text: string;
}

const CODE = /\.(?:[cm]?[jt]sx?|py|go|rs|svelte|vue)$/;
const SUPPRESSED =
  /(?:\/\/|\/\*|#|<!--)\s*(?:@ts-(?:ignore|nocheck|expect-error)|eslint-disable|biome-ignore|oxlint-disable|type:\s*ignore|pyright:\s*ignore|noqa|pylint:\s*disable|nolint|istanbul ignore|[cv]8 ignore|pragma:\s*no cover)|^\s*#!?\[allow\(/;
const SKIPPED =
  /\b(?:it|test|describe|suite|context)\.(?:skip|only|todo|fixme|fails)\b(?!\(\s*[^"'`\s])|\bx(?:it|describe|test)\s*\(|\bt\.Skip(?:f|Now)?\(|@(?:pytest\.mark\.(?:skip|xfail)|unittest\.skip)\b(?!if)|\bpytest\.skip\(|^\s*#\[ignore/;
const SWALLOWED = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}|\.catch\(\s*(?:\(\s*\w*\s*\)|\w+)\s*=>\s*(?:\{\s*\}|undefined|null)\s*\)|\bexcept\b[^\n:]*:\s*pass\b|^\s*_\s*=\s*err\s*$/gm;
const ASSERTION = /\bexpect\w*\s*\(|\bassert\w*(?:\s*\(|\.\w+\s*\(|!\s*\(|_\w+!)|^\s*assert\s|\brequire\.\w+\(|\bt\.(?:Error|Fatal)f?\(|\.should\b/;
const TEST_CASE = /\b(?:it|test)(?:\.(?:each|concurrent|skip|only|todo)\b[^("'`]*)?\s*\(\s*(["'`])(.+?)\1|^\s*(?:async\s+)?def\s+(test_\w+)|^func\s+(Test\w+)|#\[(?:tokio::)?test\]/;

/** `//nolint:gosec // the query is a constant` says why, which is what a reviewer would ask for. */
const explained = (line: string): boolean => {
  const comment = line.slice(Math.max(0, line.search(SUPPRESSED)));
  return (comment.replace(/^\W*[@\w-]+(?::\s*[\w,[\] -]+?(?=\s+(?:\/\/|--|#)|$))?/, "").match(/[\p{L}]{2,}/gu)?.length ?? 0) >= 3;
};

/** Text in quotes is data, as in a test that checks this very rule. */
const withoutStrings = (line: string): string => line.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""');

interface Hit {
  line: number;
  text: string;
}

function hits(text: string, pattern: RegExp): Hit[] {
  const lines = text.split("\n");
  if (pattern.global) {
    return [...text.matchAll(pattern)].map((m) => {
      const line = text.slice(0, m.index + (m[0].length - m[0].trimStart().length)).split("\n").length;
      return { line, text: (lines[line - 1] ?? "").trim() };
    });
  }
  return lines.flatMap((l, i) => (pattern.test(withoutStrings(l)) ? [{ line: i + 1, text: l.trim() }] : []));
}

/** Those in `after` beyond what `before` already had, wherever it stood: moved code is not new. */
function added(files: readonly FileChange[], pattern: RegExp): Array<Hit & { path: string }> {
  const known = new Map<string, number>();
  for (const f of files) for (const h of hits(f.before, pattern)) known.set(h.text, (known.get(h.text) ?? 0) + 1);
  return files.flatMap((f) => hits(f.after, pattern).flatMap((h) => {
    const left = known.get(h.text) ?? 0;
    if (left === 0) return [{ ...h, path: f.path }];
    known.set(h.text, left - 1);
    return [];
  }));
}

function testNames(text: string): string[] {
  return text.split("\n").flatMap((l) => {
    const m = TEST_CASE.exec(l);
    return m === null ? [] : [m[2] ?? m[3] ?? m[4] ?? "#[test]"];
  });
}

/** Ways a change makes checks easier to pass without making the code better. */
export function findWeakenings(changes: readonly FileChange[]): Weakening[] {
  const files = changes.filter((f) => CODE.test(f.path));
  const tests = files.filter((f) => f.isTest);
  const source = files.filter((f) => !f.isTest);
  const of = (rule: Weakening["rule"], found: ReadonlyArray<Hit & { path: string }>): Weakening[] => found.map(({ path, line, text }) => ({ rule, path, line, text }));

  const removed: Weakening[] = [];
  const kept = new Set(tests.flatMap((f) => testNames(f.after)));
  const afterCount = tests.reduce((n, f) => n + testNames(f.after).length, 0);
  const beforeCount = tests.reduce((n, f) => n + testNames(f.before).length, 0);
  for (const f of tests) {
    const before = testNames(f.before);
    const gone = before.filter((n) => n !== "#[test]" && !kept.has(n));
    if (gone.length > 0 && afterCount < beforeCount) {
      removed.push({ rule: "removed-test", path: f.path, line: 1, text: gone.slice(0, 3).join(", ") + (gone.length > 3 ? ` and ${gone.length - 3} more` : "") });
    }
    // With as many tests as before but fewer assertions, the tests that are left check less.
    const lost = hits(f.before, ASSERTION).length - hits(f.after, ASSERTION).length;
    if (f.after !== "" && lost > 0 && testNames(f.after).length >= before.length) {
      removed.push({ rule: "fewer-assertions", path: f.path, line: 1, text: `${lost} fewer than before` });
    }
  }
  return [
    ...of("skipped-test", added(tests, SKIPPED)),
    ...removed,
    ...of("suppressed-check", added(source, SUPPRESSED).filter((h) => !explained(h.text))),
    ...of("swallowed-error", added(source, SWALLOWED)),
  ];
}

const SAYS: Record<Weakening["rule"], string> = {
  "skipped-test": "a test is switched off",
  "removed-test": "tests were removed",
  "fewer-assertions": "the tests here check less than before",
  "suppressed-check": "a check is silenced",
  "swallowed-error": "an error is thrown away",
};

function textsAt(root: string, sha: string, paths: readonly string[]): Map<string, string> {
  const out = execFileSync("git", ["cat-file", "--batch"], {
    cwd: root, input: paths.map((p) => `${sha}:${p}\n`).join(""), stdio: ["pipe", "pipe", "ignore"], maxBuffer: 1024 * 1024 * 1024,
  });
  const found = new Map<string, string>();
  let at = 0;
  for (const path of paths) {
    const end = out.indexOf(10, at);
    if (end < 0) break;
    const [, type, size] = out.toString("utf8", at, end).split(" ");
    at = end + 1;
    if (type !== "blob") continue;
    found.set(path, out.toString("utf8", at, at + Number(size)));
    at += Number(size) + 1;
  }
  return found;
}

/** Warnings unless the config asks to block: each of these is sometimes right. */
export function auditStandards(paths: ResolvedWorktreeStorePaths, config: KolidConfig): SarifLog {
  const { worktreeRoot: root, indexBaseSha: sha } = paths;
  const globs = (config.proof?.testGlobs ?? DEFAULT_TEST_GLOBS).map(globToRegExp);
  // A name with a line break would shift every answer after it.
  const changed = fingerprint(paths).changed.filter((p) => CODE.test(p) && !p.includes("\n"));
  const before = changed.length === 0 ? new Map<string, string>() : textsAt(root, sha, changed);
  const now = (path: string): string => {
    try {
      return readFileSync(join(root, path), "utf8");
    } catch {
      return "";
    }
  };
  const level = config.standards === "block" ? "error" : "warning";
  const results = findWeakenings(
    changed.map((path) => ({ path, before: before.get(path) ?? "", after: now(path), isTest: globs.some((g) => g.test(path)) })),
  ).map(({ rule, path, line, text }): SarifResult => ({
    ruleId: `kolid/${rule}`,
    level,
    message: { text: `${SAYS[rule]}: ${text.slice(0, 160)}` },
    locations: [{ physicalLocation: { artifactLocation: { uri: path }, region: { startLine: line } } }],
  }));
  return { version: "2.1.0", runs: [{ tool: { driver: { name: "kolid-standards" } }, results }] };
}
