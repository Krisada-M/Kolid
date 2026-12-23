#!/usr/bin/env node
/**
 * Replays real migrations through the Contract Gate.
 *
 *   node evals/contracts/replay.mjs <clone> <list> [pattern]
 *
 * list: lines of "<commit>\t<path>". pattern: the files that hold the contracts, migrations by default.
 *
 * Each commit is checked twice:
 *   whole   the commit as merged. It passed review and CI, so a block is presumed wrong until read.
 *   alone   only its contract files on top of the parent. Code the commit had to change should block.
 */
import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
import { findBrokenContracts } from "../../packages/analyze/dist/index.js";
import { GoDomainProvider } from "../../packs/go/dist/index.js";
import { JsonDomainProvider } from "../../packs/json/dist/index.js";
import { RustDomainProvider } from "../../packs/rust/dist/index.js";
import { SqlDomainProvider } from "../../packs/sql/dist/index.js";
import { TsDomainProvider } from "../../packs/ts/dist/index.js";

const [repo, listFile, pattern = "migrat.*\\.sql$"] = process.argv.slice(2);
const holdsContracts = new RegExp(pattern, "i");
if (listFile === undefined) {
  console.error("usage: replay.mjs <clone> <list>");
  process.exit(1);
}
const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 1 << 30 });

const cat = spawn("git", ["-C", repo, "cat-file", "--batch"], { stdio: ["pipe", "pipe", "inherit"] });
const waiting = [];
let buffer = Buffer.alloc(0);
cat.stdout.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (waiting.length > 0) {
    const eol = buffer.indexOf(10);
    if (eol < 0) return;
    const size = Number(buffer.toString("utf8", 0, eol).split(" ")[2]);
    if (Number.isNaN(size)) { buffer = buffer.subarray(eol + 1); waiting.shift()(""); continue; }
    if (buffer.length < eol + 2 + size) return;
    waiting.shift()(buffer.toString("utf8", eol + 1, eol + 1 + size));
    buffer = buffer.subarray(eol + 2 + size);
  }
});
const blob = (oid) => new Promise((done) => { waiting.push(done); cat.stdin.write(`${oid}\n`); });

const providers = [new GoDomainProvider(), new JsonDomainProvider(), new RustDomainProvider(), new SqlDomainProvider(), new TsDomainProvider()];
const nothing = { isFile: () => false, isDirectory: () => false, subdirectories: () => [], read: () => undefined };
const cache = new Map();
const MAYBE_SQL = /\b(select|insert|update|delete|table!|(pg|mysql|sqlite)Table|env|fetch|axios)/i;

async function edgesOf(path, oid) {
  const provider = providers.find((p) => p.canHandle(path));
  if (provider === undefined || /(^|\/)(node_modules|vendor|dist)\//.test(path)) return [];
  const key = `${oid} ${path}`;
  if (!cache.has(key)) {
    const text = await blob(oid);
    let edges = [];
    if (text.length < 2_000_000 && (provider.id === "sql" || provider.id === "json" || MAYBE_SQL.test(text))) {
      const out = await provider.extract({ repoRoot: "/", relativePath: path, sourceText: text, sizeBytes: text.length, files: nothing });
      edges = out.edges.filter((e) => /^(sql:\/\/table|env:|endpoint:|config:)/.test(e.targetUri)).map((e) => ({ ...e, filePath: path }));
    }
    cache.set(key, edges);
  }
  return cache.get(key);
}

const tree = (commit) =>
  new Map(git("ls-tree", "-r", "-z", commit).split("\0").filter(Boolean).flatMap((l) => {
    const [meta, path] = l.split("\t");
    const [, type, oid] = meta.split(" ");
    return type === "blob" ? [[path, oid]] : [];
  }));

async function gate(files, base) {
  const changed = [...new Set([...files.keys(), ...base.keys()])].filter((p) => files.get(p) !== base.get(p));
  const byTarget = new Map();
  const byKind = new Map();
  for (const [path, oid] of files) {
    for (const e of await edgesOf(path, oid)) {
      (byTarget.get(e.targetUri) ?? byTarget.set(e.targetUri, []).get(e.targetUri)).push(e);
      (byKind.get(e.kind) ?? byKind.set(e.kind, []).get(e.kind)).push(e);
    }
  }
  const gone = [];
  for (const path of changed) if (base.has(path)) gone.push(...(await edgesOf(path, base.get(path))));
  return findBrokenContracts({
    getReplacedEdgesByKind: (kind) => gone.filter((e) => e.kind === kind),
    getDeltaChanges: () => changed.map((filePath) => ({ filePath })),
    getAllEdgesByKind: (kind) => byKind.get(kind) ?? [],
    getIncomingEdges: (uri) => byTarget.get(uri) ?? [],
  });
}

const total = { migrations: 0, wholeBlocked: 0, aloneBlocked: 0, aloneSites: 0, aloneConfirmed: 0 };
for await (const line of createInterface({ input: (await import("node:stream")).Readable.from(readFileSync(listFile, "utf8")) })) {
  const [commit, path] = line.split("\t");
  if (path === undefined) continue;
  const parent = tree(`${commit}^`);
  const after = tree(commit);
  const whole = (await gate(after, parent)).filter((b) => b.certain);
  const onlySql = new Map(parent);
  for (const [p, oid] of after) if (holdsContracts.test(p) && parent.get(p) !== oid) onlySql.set(p, oid);
  const alone = (await gate(onlySql, parent)).filter((b) => b.certain);
  const touched = (b) => after.get(b.user.filePath) !== parent.get(b.user.filePath);

  total.migrations++;
  total.wholeBlocked += whole.length > 0 ? 1 : 0;
  total.aloneBlocked += alone.length > 0 ? 1 : 0;
  total.aloneSites += alone.length;
  total.aloneConfirmed += alone.filter(touched).length;
  for (const b of whole.slice(0, 5)) {
    console.log(`BLOCK ${commit.slice(0, 10)} ${b.user.filePath}:${b.user.line} uses ${b.contractUri}, removed at ${b.removedAt.filePath}:${b.removedAt.line}`);
  }
}
cat.stdin.end();
console.log(JSON.stringify(total));
