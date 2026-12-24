#!/usr/bin/env node
/**
 * How often the risk of a symbol stays UNKNOWN, and whether searching by name can be trusted.
 *
 *   node evals/risk/run.mjs <indexed repo>
 */
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import { computeReverseImpact } from "../../packages/analyze/dist/index.js";
import { isCodeSymbol, nameUses, wordOf } from "../../packages/analyze/dist/unlinked.js";
import { findMentions, UnifiedReadView } from "../../packages/store/dist/index.js";

const root = path.resolve(process.argv[2] ?? ".");
const bases = path.join(execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: root, encoding: "utf8" }).trim(), "kolid/bases");
const view = new UnifiedReadView(path.join(bases, readdirSync(bases).find((f) => f.endsWith(".db"))));
const { nodes, edges } = view.loadGraph();
const incoming = new Map();
for (const e of edges) if (e.kind !== "defines" && e.kind !== "removes") incoming.set(e.targetUri, [...(incoming.get(e.targetUri) ?? []), e]);

const every = (list, count) => list.filter((_, i) => i % Math.max(1, Math.ceil(list.length / count)) === 0);
const symbols = nodes.filter((n) => isCodeSymbol(n) && /function|method|class|struct|const/.test(n.kind));
const unlinked = symbols.filter((n) => !incoming.has(n.symbolUri));
const called = symbols.filter((n) => incoming.get(n.symbolUri)?.some((e) => e.kind === "calls"));
const asked = every(unlinked, 400);
const hidden = every(called, 300);

const found = new Map();
const words = [...new Set([...asked, ...hidden].map(wordOf))];
for (let i = 0; i < words.length; i += 100) for (const [word, lines] of findMentions(root, words.slice(i, i + 100))) found.set(word, lines);
const mentions = (word) => found.get(word) ?? findMentions(root, [word])?.get(word);

const unknown = asked.filter((n) => computeReverseImpact(view, n.symbolUri, { mentions }).risk === "UNKNOWN").length;
let files = 0, kept = 0, wronglyNone = 0, named = 0, right = 0;
for (const n of hidden) {
  const real = new Set(incoming.get(n.symbolUri).filter((e) => e.kind === "calls" && !`${e.sourceUri}.`.startsWith(`${n.symbolUri}.`)).map((e) => e.filePath));
  if (real.size === 0) continue;
  const { uses, sharedBy } = nameUses(view, n, mentions(wordOf(n)) ?? []);
  const seen = new Set(uses.map((u) => u.path));
  files += real.size;
  kept += [...real].filter((f) => seen.has(f)).length;
  if (seen.size === 0) wronglyNone++;
  if (sharedBy === 1) {
    named += seen.size;
    right += [...seen].filter((f) => real.has(f)).length;
  }
}
const pct = (a, b) => `${((100 * a) / b).toFixed(1)}%`;
console.log(JSON.stringify({
  repo: path.basename(root), symbols: symbols.length,
  unlinked: pct(unlinked.length, symbols.length), unknown: pct((unknown / asked.length) * unlinked.length, symbols.length),
  hiddenCallerFilesFound: pct(kept, files), wronglyNone: `${wronglyNone}/${hidden.length}`, uniqueNameFilesRight: pct(right, named),
}));
