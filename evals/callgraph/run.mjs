#!/usr/bin/env node
/**
 * Scores Kolid's TypeScript call graph against the TypeScript compiler on pinned repositories.
 *
 *   node evals/callgraph/run.mjs [name...]     fails when a score drops more than 0.5 points
 *   node evals/callgraph/run.mjs --update      rewrites baseline.json with the current scores
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import ts from "typescript";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(HERE, "../../packages/cli/dist/bin.js");
const CACHE = path.join(process.env.XDG_CACHE_HOME ?? path.join(homedir(), ".cache"), "kolid-evals");
const TOLERANCE = 0.5;
const REPOS = {
  nest: { url: "https://github.com/nestjs/nest", root: "packages" },
  vue: { url: "https://github.com/vuejs/core", root: "packages" },
};
const TEST = /\.(test|spec|test-d)\.|\.d\.ts|(^|\/)(test|tests|__tests__|dts-test)\//;

const args = process.argv.slice(2);
const update = args.includes("--update");
const names = args.filter((a) => !a.startsWith("--"));
const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 1 << 28 });

function checkout(name, { url }) {
  const dir = path.join(CACHE, name);
  if (!existsSync(path.join(dir, ".git"))) {
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q");
    git(dir, "remote", "add", "origin", url);
  }
  git(dir, "fetch", "-q", "--depth", "1", "origin", PINS[name]);
  git(dir, "checkout", "-qf", PINS[name]);
  return dir;
}

/** Calls the compiler can resolve to a function or method declared in the repository. */
function compilerCalls(root, prefix) {
  const files = git(root, "ls-files", `${prefix}/*.ts`, `${prefix}/*.tsx`).trim().split("\n").filter((f) => !TEST.test(f)).map((f) => path.join(root, f));
  const options = ts.readConfigFile(path.join(root, "tsconfig.json"), ts.sys.readFile).config.compilerOptions ?? {};
  for (const key of ["types", "composite", "rootDir", "module", "moduleResolution"]) delete options[key];
  const converted = ts.convertCompilerOptionsFromJson({ ...options, baseUrl: ".", module: "esnext", moduleResolution: "bundler" }, root).options;
  const program = ts.createProgram(files, { ...converted, noEmit: true, allowImportingTsExtensions: true, skipLibCheck: true, types: [] });
  const checker = program.getTypeChecker();
  const known = new Set(files);
  const label = (n) => (n.name && (ts.isIdentifier(n.name) || ts.isPrivateIdentifier(n.name)) ? n.name.text : undefined);
  const isFn = (e) => e !== undefined && (ts.isArrowFunction(e) || ts.isFunctionExpression(e));
  const calls = [];
  for (const source of program.getSourceFiles()) {
    if (!known.has(source.fileName)) continue;
    const visit = (n, enclosing) => {
      const named =
        ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isAccessor(n) || ts.isClassDeclaration(n) || ts.isFunctionExpression(n) ||
        ((ts.isVariableDeclaration(n) || ts.isPropertyDeclaration(n)) && n.initializer);
      const inside = named && label(n) ? [...enclosing, label(n)] : enclosing;
      if (ts.isCallExpression(n)) {
        let symbol = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(n.expression) ? n.expression.name : n.expression);
        if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
        for (const d of symbol?.declarations ?? []) {
          const file = d.getSourceFile();
          if (!known.has(file.fileName)) continue;
          const kind =
            (ts.isFunctionDeclaration(d) && d.parent === file) || (ts.isVariableDeclaration(d) && isFn(d.initializer) && d.parent.parent.parent === file) ? "function"
            : ts.isMethodDeclaration(d) ? "method" : undefined;
          if (kind === undefined) continue;
          const call = { kind, from: path.relative(root, source.fileName), enclosing: inside, to: path.relative(root, file.fileName), name: label(d) };
          if (!(call.from === call.to && inside.includes(call.name))) calls.push(call);
          break;
        }
      }
      ts.forEachChild(n, (k) => visit(k, inside));
    };
    visit(source, []);
  }
  return calls;
}

function kolidCalls(root) {
  rmSync(path.join(root, ".git", "kolid"), { recursive: true, force: true });
  execFileSync(process.execPath, [CLI, "index"], { cwd: root, stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, NODE_NO_WARNINGS: "1" } });
  const bases = path.join(root, ".git", "kolid", "bases");
  const db = new DatabaseSync(path.join(bases, readdirSync(bases).find((f) => f.endsWith(".db"))), { readOnly: true });
  const alias = new Map(db.prepare("SELECT source_uri s, target_uri t FROM edges WHERE kind = 'reexports' AND instr(source_uri, '#') > 0").all().map((r) => [r.s, r.t]));
  const found = new Set();
  for (const { s, t } of db.prepare("SELECT source_uri s, target_uri t FROM edges WHERE kind = 'calls'").all()) {
    let target = t;
    for (let i = 0; i < 9 && alias.has(target); i++) target = alias.get(target);
    const [toFile, toName = ""] = target.replace(/^\w+:\/\//, "").split("#");
    const [fromFile, fromName] = s.replace(/^\w+:\/\//, "").split("#");
    const owners = fromName === undefined ? [path.basename(fromFile)] : fromName.split(".");
    for (const owner of owners) found.add(`${fromFile}|${owner}|${toFile}|${toName.split(".").pop()}`);
  }
  db.close();
  return found;
}

function score(calls, found, kind) {
  const callers = new Map();
  for (const c of calls) if (c.kind === kind) callers.set(`${c.from}|${c.enclosing.join(">")}|${c.to}|${c.name}`, c);
  const right = [...callers.values()].filter((c) =>
    (c.enclosing.length > 0 ? c.enclosing : [path.basename(c.from)]).some((owner) => found.has(`${c.from}|${owner}|${c.to}|${c.name}`)),
  );
  return { rightCaller: Math.round((1000 * right.length) / callers.size) / 10, calls: callers.size };
}

const PINS = JSON.parse(readFileSync(path.join(HERE, "pins.json"), "utf8"));
const baselineFile = path.join(HERE, "baseline.json");
const baseline = existsSync(baselineFile) ? JSON.parse(readFileSync(baselineFile, "utf8")) : {};
let failed = false;
for (const [name, repo] of Object.entries(REPOS)) {
  if (names.length > 0 && !names.includes(name)) continue;
  const root = checkout(name, repo);
  const calls = compilerCalls(root, repo.root);
  const unit = (f) => f.split("/").slice(0, 2).join("/");
  // Without cross-package calls the compiler did not follow path aliases, and any score is meaningless.
  if (!calls.some((c) => unit(c.from) !== unit(c.to))) throw new Error(`${name}: the reference has no cross-package calls`);
  const found = kolidCalls(root);
  const result = { function: score(calls, found, "function"), method: score(calls, found, "method") };
  for (const kind of ["function", "method"]) {
    const was = baseline[name]?.[kind]?.rightCaller;
    const now = result[kind].rightCaller;
    const drop = was !== undefined && now < was - TOLERANCE;
    failed ||= drop && !update;
    console.log(`${name} ${kind}: right caller ${now}% of ${result[kind].calls}${was === undefined ? "" : ` (baseline ${was}%)`}${drop ? "  DROPPED" : ""}`);
  }
  baseline[name] = result;
}
if (update) writeFileSync(baselineFile, `${JSON.stringify(baseline, null, 2)}\n`);
process.exit(failed ? 1 : 0);
