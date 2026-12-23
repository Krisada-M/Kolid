#!/usr/bin/env node
/**
 * Scores Kolid's call links for Python, Go and Rust against each language's own tools: pyright, go/types, rust-analyzer.
 *
 *   node evals/languages/run.mjs <python|go|rust> <repo> [directory] [max calls]
 *
 * Every call that the server resolves to a function or method declared in the repository should have
 * a link from the same position to that declaration. SHOW=n lists calls that are wrong or missing.
 */
import { execFileSync, spawn } from "node:child_process";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { loadGrammars, parseSource } from "../../packs/syntax/dist/index.js";

const [language, repo, only = "", max = "4000"] = process.argv.slice(2);
const SERVERS = {
  python: { command: ["pyright-langserver", "--stdio"], files: ["*.py"], test: /(^|\/)(tests?|testing|docs|docs_src|examples?|benchmarks?)\/|(^|\/)(test_|conftest)|_test\.py$/ },
  go: { files: ["*.go"], test: /_test\.go$|(^|\/)(testdata|vendor)\// },
  rust: { command: [process.env.RUST_ANALYZER ?? "rust-analyzer"], files: ["*.rs"], test: /(^|\/)(tests|benches|examples)\// },
};
const { command, files, test } = SERVERS[language];
const root = path.resolve(repo);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(HERE, "../../packages/cli/dist/bin.js");

const sources = new Map();
for (const f of execFileSync("git", ["ls-files", ...files], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 }).trim().split("\n")) {
  if (f.startsWith(only) && !test.test(f)) sources.set(f, readFileSync(path.join(root, f), "utf8").replaceAll("\r\n", "\n"));
}

/** Asks a language server where each call leads. */
async function askServer() {
  /** Position of the called name in every call. */
  await loadGrammars(language);
  let calls = [];
  for (const [file, text] of sources) {
    const lines = text.split("\n");
    const visit = (n) => {
      if (n.type === "call" || n.type === "call_expression") {
        let fn = n.kids.find((k) => k.field === "function");
        while (fn !== undefined && ["attribute", "selector_expression", "field_expression", "scoped_identifier", "generic_function", "parenthesized_expression"].includes(fn.type)) {
          fn = fn.kids.find((k) => ["attribute", "field", "name", "function"].includes(k.field)) ?? fn.kids[0];
        }
        if (fn !== undefined && /identifier/.test(fn.type)) calls.push({ file, line: fn.line, col: fn.col, name: lines[fn.line - 1].slice(fn.col - 1).match(/^\w+/)?.[0] });
      }
      n.kids.forEach(visit);
    };
    visit(parseSource(language, file, text));
  }
  const step = Math.max(1, calls.length / Number(max));
  calls = calls.filter((_, i) => Math.floor(i / step) !== Math.floor((i - 1) / step));

  const server = spawn(command[0], command.slice(1), { cwd: root, stdio: ["pipe", "pipe", "ignore"] });
  const waiting = new Map();
  let nextId = 1;
  let buffer = Buffer.alloc(0);
  let busy = 0;
  let lastProgress = Date.now();
  const send = (message) => {
    const body = JSON.stringify({ jsonrpc: "2.0", ...message });
    server.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  };
  const request = (method, params) => new Promise((done) => { waiting.set(nextId, done); send({ id: nextId++, method, params }); });
  server.stdout.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const end = buffer.indexOf("\r\n\r\n");
      if (end < 0) return;
      const length = Number(/Content-Length: (\d+)/i.exec(buffer.toString("utf8", 0, end))[1]);
      if (buffer.length < end + 4 + length) return;
      const message = JSON.parse(buffer.toString("utf8", end + 4, end + 4 + length));
      buffer = buffer.subarray(end + 4 + length);
      if (message.method === "$/progress") {
        busy += message.params.value.kind === "begin" ? 1 : message.params.value.kind === "end" ? -1 : 0;
        lastProgress = Date.now();
      }
      if (message.id !== undefined && message.method !== undefined) {
        send({ id: message.id, result: message.method === "workspace/configuration" ? message.params.items.map(() => null) : null });
      } else if (message.id !== undefined) { waiting.get(message.id)?.(message.result); waiting.delete(message.id); }
    }
  });
  const uri = (f) => pathToFileURL(path.join(root, f)).href;
  await request("initialize", {
    processId: process.pid, rootUri: pathToFileURL(root).href, workspaceFolders: [{ uri: pathToFileURL(root).href, name: "r" }],
    capabilities: { window: { workDoneProgress: true }, workspace: { configuration: true, workspaceFolders: true }, textDocument: { definition: { linkSupport: false } } },
    initializationOptions: language === "rust" ? { checkOnSave: false, cargo: { buildScripts: { enable: false }, sysrootSrc: process.env.RUST_SRC }, procMacro: { enable: false } } : undefined,
  });
  send({ method: "initialized", params: {} });
  const languageId = language;
  for (const f of new Set(calls.map((c) => c.file))) send({ method: "textDocument/didOpen", params: { textDocument: { uri: uri(f), languageId, version: 1, text: sources.get(f) } } });
  if (language !== "python") {
    await new Promise((r) => setTimeout(r, 8000));
    while (busy > 0 || Date.now() - lastProgress < 5000) await new Promise((r) => setTimeout(r, 500));
  }
  for (const c of calls) {
    const found = await request("textDocument/definition", { textDocument: { uri: uri(c.file) }, position: { line: c.line - 1, character: c.col - 1 } });
    const all = Array.isArray(found) ? found : found ? [found] : [];
    c.targets = all.flatMap((d) => {
      const file = path.relative(root, fileURLToPath(d.uri ?? d.targetUri));
      return sources.has(file) ? [{ file, line: (d.range ?? d.targetRange).start.line + 1 }] : [];
    });
  }
  server.kill();
  return calls;
}

/** go/types answers for a whole module at once. */
function askGoTypes() {
  const out = execFileSync("go", ["run", ".", root], { cwd: path.join(HERE, "gocalls"), encoding: "utf8", maxBuffer: 1 << 30, env: { ...process.env, CGO_ENABLED: "0" } });
  const calls = out.trim().split("\n").map((l) => JSON.parse(l)).filter((c) => sources.has(c.file) && !c.self);
  return calls.map((c) => ({ ...c, targets: [{ file: c.to, line: c.at }] }));
}

const calls = language === "go" ? askGoTypes() : await askServer();
rmSync(path.join(root, ".git", "kolid"), { recursive: true, force: true });
const started = Date.now();
execFileSync(process.execPath, [CLI, "index"], { cwd: root, stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, NODE_NO_WARNINGS: "1" } });
const seconds = (Date.now() - started) / 1000;
const bases = path.join(root, ".git", "kolid", "bases");
const db = new DatabaseSync(path.join(bases, readdirSync(bases).find((f) => f.endsWith(".db"))), { readOnly: true });
const spans = new Map(db.prepare("SELECT n.symbol_uri u, n.kind k, f.relative_path p, n.start_line s, n.end_line e FROM nodes n JOIN files f ON f.id = n.file_id").all().map((r) => [r.u, r]));
const links = new Map();
for (const r of db.prepare("SELECT e.target_uri t, f.relative_path p, e.line l, e.col c FROM edges e JOIN files f ON f.id = e.file_id WHERE e.kind = 'calls'").all()) links.set(`${r.p}:${r.l}:${r.c}`, r.t);
db.close();

const lineText = (t) => sources.get(t.file).split("\n")[t.line - 1] ?? "";
const CALLABLE = /^\s*(?:@|(?:async\s+)?def\s|func\b|(?:pub(?:\([^)]*\))?\s+|default\s+|const\s+|async\s+|unsafe\s+|extern\s+(?:"[^"]*"\s+)?)*fn\s)/;
const score = { right: 0, wrong: 0, missing: 0, extra: 0 };
let show = Number(process.env.SHOW ?? 0);
for (const c of calls) {
  const link = links.get(`${c.file}:${c.line}:${c.col}`);
  // rust-analyzer leads these to the trait method they end up in, which has another name.
  if (language === "rust" && /^(?:to_string|into|try_into|parse)$/.test(c.name)) continue;
  const target = c.targets.find((t) => CALLABLE.test(lineText(t)) || (language === "go" && /^\s*\w+\(/.test(lineText(t))));
  // A function that calls itself is no link worth having.
  if (target !== undefined && target.file === c.file && [...spans.values()].some((s) => s.p === c.file && s.s <= c.line && c.line <= s.e && target.line >= s.s && target.line <= s.e && s.u.endsWith(c.name))) continue;
  if (target === undefined) {
    if (link !== undefined && c.targets.length === 0) score.extra++;
    continue;
  }
  const node = link === undefined ? undefined : spans.get(link);
  const ok = node !== undefined && c.targets.some((t) => t.file === node.p && t.line >= node.s && t.line <= node.e && (link.split(/[.#]/).at(-1) === c.name || c.name === "cls" || c.name === "Self"));
  if (ok) score.right++;
  else {
    score[link === undefined ? "missing" : "wrong"]++;
    if (show-- > 0) console.log(`${link === undefined ? "missing" : "WRONG  "} ${c.file}:${c.line}:${c.col} ${sources.get(c.file).split("\n")[c.line - 1].trim().slice(0, 100)}  -> ${target.file}:${target.line}${link ? ` got ${link}` : ""}`);
  }
}
const total = score.right + score.wrong + score.missing;
console.log(JSON.stringify({ repo: path.basename(root), language, files: sources.size, calls: total, linked: `${((100 * score.right) / total).toFixed(1)}%`, wrong: `${((100 * score.wrong) / total).toFixed(2)}%`, unknownToServer: score.extra, indexSeconds: seconds }));
process.exit(0);
