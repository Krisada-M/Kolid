import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildBaseStore, UnifiedReadView } from "../packages/store/dist/index.js";
import { computeReverseImpact } from "../packages/analyze/dist/index.js";
import { LazyDomainRegistry } from "../packages/ingest/dist/index.js";
import { TsDomainProvider } from "../packs/ts/dist/index.js";

const FILES: Record<string, string> = {
  "src/paths.ts": "export const mergePath = (a: string, b: string) => a + b;\n",
  "src/other/paths.ts": "export function mergePath(...p: string[]) { return p.join('/'); }\n",
  // The caller is declared in a form that spans lines and wraps a callback.
  "src/client.ts": `import { mergePath } from "./paths";
class RequestImpl {
  send() { return 1; }
}
const proxy = (fn: () => string) => fn;
export const hc = <T extends string>(
  base: T
) =>
  proxy(function callback() {
    // mergePath("in", "a comment");
    return mergePath(base, "x");
  });
export const later = () => new RequestImpl().send();
`,
  "src/server.ts": `import { mergePath } from "./other/paths";
export interface Router { match(path: string): string }
export class BaseServer {
  protected addRoute(path: string) { return mergePath("/", path); }
}
export class Server extends BaseServer implements Router {
  constructor(private router: Router) { super(); }
  get(path: string) { return this.addRoute(path); }
  match(path: string) { return this.router.match(path); }
}
`,
  "src/index.ts": 'export * from "./server";\nexport { default as boot } from "./boot";\n',
  "src/boot.ts": `import { Server, type Router } from "./index";
const make = (r: Router) => new Server(r);
export default function start(r: Router) {
  const server = make(r);
  return server.get("/home");
}
`,
  "src/main.ts": `import { boot } from "./index";
import * as paths from "./paths";
import { relay } from "./relay";
export function relayed() { return relay(); }
export function main() { boot({ match: (p) => p }); return paths.mergePath("a", "b"); }
export function shadow(mergePath: (a: string) => string) { return mergePath("not the import"); }
`,
  "src/task.ts": "export const task = () => 1;\n",
  "src/step.ts": "export const next = () => 2;\n",
  "src/lazy.ts": `export async function split() { const { task } = await import("./task"); return task(); }
export async function whole() { const m = await import("./task"); return m.task(); }
export async function inline() { return (await import("./task")).task(); }
export function chained() { return import("./task").then((m) => m.task()); }
export async function together() {
  const [{ task }, step] = await Promise.all([import("./task"), import("./step")]);
  return task() + step.next();
}
`,
  "src/relay.ts": 'import { later } from "./client";\nexport { later as relay };\n',
  "src/handlers.ts": `export interface Context { json(x: unknown): string }
export type Handler = (c: Context) => string;
export const on = (path: string, h: Handler) => h;
export const users = on("/users", (c) => c.json([]));
export const all = (list: Context[]) => list.map((c) => {
  c.json(0);
  return c.json(1);
});
`,
  "src/view.tsx": `import { hc } from "./client";
export function Button() { return <b>ok</b>; }
export function Page() { return <div><Button /></div>; }
export const table = { run() { return hc("x"); } };
setTimeout(Page, 1);
`,
};

describe("TypeScript call graph", () => {
  let dir: string;
  let view: UnifiedReadView;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "kolid-calls-"));
    for (const [path, text] of Object.entries(FILES)) {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), text, "utf8");
    }
    const registry = new LazyDomainRegistry();
    registry.registerEager(new TsDomainProvider());
    const db = join(dir, ".kolid", "base.db");
    await buildBaseStore({ repoRoot: dir, baseDbPath: db, extractFile: (ctx) => registry.extractFile(ctx) });
    view = new UnifiedReadView(db);
  });
  after(async () => {
    view?.close();
    await rm(dir, { recursive: true, force: true });
  });

  const callers = (uri: string, kind = "calls") =>
    [...new Set(view.getIncomingEdges(uri).filter((e) => e.kind === kind).map((e) => e.sourceUri))].sort();

  it("names the function that encloses a call, not the last declaration above it", () => {
    assert.deepEqual(callers("ts://src/paths.ts#mergePath"), ["ts://src/client.ts#hc", "ts://src/main.ts#main"]);
  });

  it("follows modules loaded while running", () => {
    const lazy = callers("ts://src/task.ts#task").map((c) => c.split("#")[1]);
    assert.deepEqual(lazy, ["chained", "inline", "split", "together", "whole"]);
    assert.deepEqual(callers("ts://src/step.ts#next"), ["ts://src/lazy.ts#together"]);
  });

  it("ignores comments and names shadowed by a parameter", () => {
    const lines = view.getIncomingEdges("ts://src/paths.ts#mergePath").map((e) => e.line);
    assert.deepEqual(lines.sort(), [11, 5]);
    assert.ok(!callers("ts://src/paths.ts#mergePath").includes("ts://src/main.ts#shadow"));
  });

  it("indexes methods and links this, inherited, constructed and injected receivers", () => {
    assert.deepEqual(callers("ts://src/server.ts#BaseServer.addRoute"), ["ts://src/server.ts#Server.get"]);
    assert.deepEqual(callers("ts://src/server.ts#Server.get"), ["ts://src/boot.ts#start"]);
    assert.deepEqual(callers("ts://src/server.ts#Router.match"), ["ts://src/server.ts#Server.match"]);
    assert.deepEqual(callers("ts://src/client.ts#RequestImpl.send"), ["ts://src/client.ts#later"]);
    assert.deepEqual(callers("ts://src/other/paths.ts#mergePath"), ["ts://src/server.ts#BaseServer.addRoute"]);
  });

  it("types callback parameters from the function they are passed to", () => {
    assert.deepEqual(callers("ts://src/handlers.ts#Context.json"), ["ts://src/handlers.ts#all", "ts://src/handlers.ts#users"]);
  });

  it("links an interface method to its implementations", () => {
    assert.deepEqual(callers("ts://src/server.ts#Server.match", "dispatches"), ["ts://src/server.ts#Router.match"]);
    assert.deepEqual(callers("ts://src/server.ts#BaseServer", "extends"), ["ts://src/server.ts#Server"]);
  });

  it("links JSX, object methods and functions passed as values", () => {
    assert.deepEqual(callers("ts://src/view.tsx#Button", "renders"), ["ts://src/view.tsx#Page"]);
    assert.deepEqual(callers("ts://src/client.ts#hc"), ["ts://src/view.tsx#table.run"]);
    assert.deepEqual(callers("ts://src/view.tsx#Page", "references"), ["file://src/view.tsx"]);
  });

  it("follows a default export through a renaming barrel", () => {
    const hops = computeReverseImpact(view, "ts://src/boot.ts#start").hops.map((h) => h.sourceUri);
    assert.ok(hops.includes("ts://src/main.ts#main"), hops.join());
  });

  it("follows an import that is exported again by a separate statement", () => {
    const hops = computeReverseImpact(view, "ts://src/client.ts#later").hops.map((h) => h.sourceUri);
    assert.deepEqual(hops, ["ts://src/relay.ts#relay", "ts://src/main.ts#relayed"]);
  });

  it("covers every definition of an ambiguous name and lists them", () => {
    const impact = computeReverseImpact(view, "mergePath");
    assert.deepEqual(impact.candidates?.map((c) => c.symbolUri).sort(), [
      "ts://src/other/paths.ts#mergePath",
      "ts://src/paths.ts#mergePath",
    ]);
    assert.match(impact.riskNote ?? "", /2 definitions/);
    const direct = impact.hops.filter((h) => h.depth === 1).map((h) => h.sourceUri);
    assert.ok(direct.includes("ts://src/client.ts#hc") && direct.includes("ts://src/server.ts#BaseServer.addRoute"));
  });

  it("reports a caller once however many lines it calls from", () => {
    const hops = computeReverseImpact(view, "ts://src/handlers.ts#Context.json").hops;
    const keys = hops.map((h) => `${h.sourceUri} ${h.targetUri} ${h.kind}`);
    assert.equal(new Set(keys).size, keys.length);
  });

  it("finds a member by bare or qualified name, and never answers for a near match", () => {
    assert.equal(computeReverseImpact(view, "addRoute").targetUri, "ts://src/server.ts#BaseServer.addRoute");
    assert.equal(computeReverseImpact(view, "BaseServer.addRoute").targetUri, "ts://src/server.ts#BaseServer.addRoute");
    const near = computeReverseImpact(view, "merge");
    assert.equal(near.risk, "UNKNOWN");
    assert.equal(near.hops.length, 0);
    assert.match(near.riskNote ?? "", /mergePath/);
  });
});
