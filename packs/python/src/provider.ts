import type { DomainExtractContext, DomainProvider, ExtractedFileResult, RepoFiles } from "@kolid/kernel/graph-types";
import { mappedTableEdges, type MappedTable } from "@kolid/pack-sql/orm";
import { HOLE, looksLikeSql, queryEdges } from "@kolid/pack-sql/query";
import {
  diskFiles, Emitter, kid, kidOf, loadGrammars, NominalResolver, parseSource,
  type Decl, type Entity, type Env, type Local, type Syn, type Type,
} from "@kolid/syntax";
import { aliases, bindLocals, decorators, readModule, statements, textOf, toExpr, type ImportBinding, type PyModule } from "./module.js";

const DATABASE_CALL = /^(?:execute|executemany|executescript|exec_driver_sql|text|fetch|fetchrow|fetchval|fetch_all|fetch_one|raw|read_sql(?:_query)?|prepare)$/;
const SAME = /^(?:copy|sorted|filter)$/;

/** Python modules of one file view. */
class Modules {
  private readonly models = new Map<string, PyModule | undefined>();
  private readonly paths = new Map<string, string | undefined>();
  private readonly found = new Map<string, Entity | undefined>();
  readonly resolver = new NominalResolver({
    separator: ".",
    lookup: (scope, name) => this.lookup(scope, name),
    child: (module, name) => this.child(module, name),
    isSelf: (name) => /^(?:\w+\.)?Self$/.test(name),
    builtin: (receiver, method) => this.builtin(receiver, method),
  });

  constructor(private readonly files: RepoFiles) {}

  add(file: string, text: string): PyModule {
    const module = readModule(file, text, parseSource("python", file, text));
    this.models.set(file, module);
    return module;
  }

  private model(file: string): PyModule | undefined {
    if (!this.models.has(file)) {
      const text = file.endsWith(".py") || file.endsWith(".pyi") ? this.files.read(file) : undefined;
      if (text === undefined) this.models.set(file, undefined);
      else this.add(file, text.replaceAll("\r\n", "\n"));
    }
    return this.models.get(file);
  }

  /** A module's file, or its directory when it is a namespace package. */
  private at(path: string): string | undefined {
    if (path === "") return undefined;
    for (const f of [`${path}/__init__.py`, `${path}.py`, `${path}.pyi`]) if (this.files.isFile(f)) return f;
    return this.files.isDirectory(path) ? path : undefined;
  }

  path(from: string, to: Pick<ImportBinding, "level" | "module">): string | undefined {
    const directory = from.split("/").slice(0, -1);
    const key = `${directory.join("/")}\0${to.level}\0${to.module}`;
    if (this.paths.has(key)) return this.paths.get(key);
    const parts = to.module === "" ? [] : to.module.split(".");
    let found: string | undefined;
    if (to.level > 0) found = this.at([...directory.slice(0, directory.length - to.level + 1), ...parts].join("/"));
    else {
      // The import path starts outside the outermost package that holds this file.
      const roots = [...directory];
      while (roots.length > 0 && this.files.isFile([...roots, "__init__.py"].join("/"))) roots.pop();
      for (let depth = roots.length; depth >= 0 && found === undefined; depth--) {
        for (const extra of [[], ["src"], ["lib"]]) {
          const candidate = this.at([...roots.slice(0, depth), ...extra, ...parts].join("/"));
          // A bare directory is only a package if nothing better turns up.
          if (candidate !== undefined && (candidate.includes(".py") || parts.length > 1)) found ??= candidate;
        }
      }
      if (found === undefined && parts.length === 1) {
        for (const extra of ["", "src/", "lib/"]) found ??= this.at(extra + (parts[0] as string));
      }
    }
    this.paths.set(key, found);
    return found;
  }

  private lookup(file: string, name: string): Entity | undefined {
    if (name === "super()") return undefined;
    const key = `${file}\0${name}`;
    if (this.found.has(key)) return this.found.get(key);
    // Breaks import cycles.
    this.found.set(key, undefined);
    const found = this.search(file, name);
    this.found.set(key, found);
    return found;
  }

  private search(file: string, name: string): Entity | undefined {
    const module = this.model(file);
    if (module === undefined) return undefined;
    const decl = module.decls.get(name);
    if (decl !== undefined) {
      const alias = aliases.get(decl);
      if (alias === undefined) return decl;
      const [head = "", ...rest] = alias.name.split(".");
      let cur = head === name ? undefined : this.lookup(file, head);
      for (const part of rest) cur = cur === undefined ? undefined : "module" in cur ? this.child(cur.module, part) : cur.members.get(part);
      return cur !== undefined && !("module" in cur) && cur.kind !== "value" ? cur : decl;
    }
    const imported = module.imports.get(name);
    if (imported !== undefined) {
      const target = this.path(file, imported);
      if (target === undefined) return undefined;
      return imported.name === undefined ? { module: target } : this.child(target, imported.name);
    }
    for (const star of module.stars) {
      const target = this.path(file, star);
      const found = target === undefined || target === file ? undefined : this.child(target, name);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  child(module: string, name: string): Entity | undefined {
    const own = this.lookup(module, name);
    if (own !== undefined) return own;
    const directory = module.endsWith("/__init__.py") ? module.slice(0, -"/__init__.py".length) : /\.pyi?$/.test(module) ? undefined : module;
    const file = directory === undefined ? undefined : this.at(`${directory}/${name}`);
    return file === undefined ? undefined : { module: file };
  }

  private builtin(receiver: Type, method: string): Type | undefined {
    if (method === "__enter__" || method === "__aenter__") {
      if (receiver.decl !== undefined) return receiver;
      return /ContextManager$/.test(receiver.name) ? receiver.args[0] : undefined;
    }
    if (/^(?:dict|Dict|defaultdict|OrderedDict|Mapping|MutableMapping)$/.test(receiver.name)) {
      if (/^(?:get|pop|setdefault)$/.test(method)) return receiver.args[1];
      if (method === "values") return { name: "list", args: [receiver.args[1]] };
      if (method === "keys") return { name: "list", args: [receiver.args[0]] };
      if (method === "items") return { name: "list", args: [{ name: "()", args: receiver.args }] };
    }
    if (method === "pop") return receiver.args[0];
    return SAME.test(method) ? receiver : undefined;
  }

  fixturesFor(file: string): string[] {
    const parts = file.split("/").slice(0, -1);
    return Array.from({ length: parts.length + 1 }, (_, i) => [...parts.slice(0, i), "conftest.py"].join("/")).filter((f) => f !== file && this.files.isFile(f));
  }

  /** Files that an import statement loads. */
  loaded(from: string, to: ImportBinding): string[] {
    const target = this.path(from, to);
    const whole = to.name === undefined ? undefined : this.child(target ?? "", to.name);
    const files = [target, whole !== undefined && "module" in whole ? whole.module : undefined];
    // `import a.b.c` runs each package on the way.
    if (to.level === 0) for (let m = to.module; m.includes("."); ) files.push(this.path(from, { level: 0, module: (m = m.slice(0, m.lastIndexOf("."))) }));
    return [...new Set(files.filter((f): f is string => f !== undefined && f !== from && /\.pyi?$/.test(f)))];
  }
}

export class PythonDomainProvider implements DomainProvider {
  readonly id = "python";
  readonly extensions = [".py", ".pyi"] as const;
  private readonly sets = new WeakMap<RepoFiles, Modules>();

  canHandle(relativePath: string): boolean {
    return /\.pyi?$/.test(relativePath);
  }

  async extract(ctx: DomainExtractContext): Promise<ExtractedFileResult> {
    await loadGrammars("python");
    const files = ctx.files ?? diskFiles(ctx.repoRoot);
    let modules = this.sets.get(files);
    if (modules === undefined) this.sets.set(files, (modules = new Modules(files)));
    const module = modules.add(ctx.relativePath, ctx.sourceText.replaceAll("\r\n", "\n"));
    const walk = new FileWalk(module, modules);
    walk.run();
    return {
      relativePath: ctx.relativePath,
      domainId: this.id,
      parseStatus: "ok",
      nodes: walk.out.nodes,
      edges: walk.out.edges,
      unresolvedRefs: [],
      objectMembers: [],
    };
  }
}

interface Where {
  owner: string;
  env: Env;
}

class FileWalk {
  readonly out: Emitter;
  private readonly src: string;
  private readonly env: Array<{ name: string; line: number; owner: string; required: boolean }> = [];

  constructor(
    private readonly module: PyModule,
    private readonly modules: Modules,
  ) {
    this.out = new Emitter(`file://${module.file}`);
    this.src = module.src;
  }

  run(): void {
    const { module, out } = this;
    const loaded = new Set<string>();
    for (const s of module.statements) {
      for (const file of this.modules.loaded(module.file, s)) {
        if (loaded.has(`${file}:${s.line}`)) continue;
        loaded.add(`${file}:${s.line}`);
        out.edge(out.fileUri, `file://${file}`, "imports", s, 0.95);
      }
    }
    // pytest loads these for the tests below them, which use their fixtures by name.
    if (/(?:^|\/)(?:test_[^/]*|[^/]*_test|conftest)\.py$/.test(module.file)) {
      for (const file of this.modules.fixturesFor(module.file)) out.edge(out.fileUri, `file://${file}`, "imports", { line: 1 }, 0.9);
    }
    for (const n of statements(module.root)) {
      const left = n.type === "expression_statement" ? kid(kidOf(n, "assignment") ?? n, "left") : undefined;
      const decl = left?.type === "identifier" ? module.decls.get(textOf(this.src, left)) : undefined;
      if (decl?.kind === "value") out.node(decl.uri, decl.name, "const", n);
    }
    this.body(module.root, { owner: out.fileUri, env: { scope: module.file } }, undefined);
    this.queries(module.root, false);
    const guarded = new Set(this.env.filter((e) => !e.required).map((e) => e.name));
    for (const e of this.env) {
      out.edges.push({
        sourceUri: e.owner, targetUri: `env://${e.name}`, kind: guarded.has(e.name) ? "reads_env_optional" : "reads_env",
        line: e.line, provenance: "cross_boundary_exact", confidence: 0.95,
      });
    }
  }

  /** Statements of a module, class or function. */
  private body(block: Syn, at: Where, owner: Decl | undefined): void {
    for (const k of block.kids) this.visit(k, at, owner);
  }

  private visit(n: Syn, at: Where, owner: Decl | undefined): void {
    switch (n.type) {
      case "decorated_definition": {
        const definition = kid(n, "definition");
        if (definition === undefined) return;
        const uri = this.define(definition, at, owner, decorators(this.src, definition, n), n);
        // A decorator is a call made when the definition runs.
        for (const d of n.kids) {
          if (d.type !== "decorator") continue;
          for (const k of d.kids) {
            if (k.type === "call") this.visit(k, { ...at, owner: uri }, undefined);
            else this.link(k, { ...at, owner: uri }, "calls");
          }
        }
        return;
      }
      case "class_definition":
      case "function_definition":
        this.define(n, at, owner, [], n);
        return;
      case "lambda": {
        const vars = new Map<string, Local>();
        const env: Env = { ...at.env, local: (name) => vars.get(name) ?? at.env.local?.(name) };
        bindLocals(this.module, n, env, vars, []);
        const body = kid(n, "body");
        if (body !== undefined) this.visit(body, { ...at, env }, undefined);
        return;
      }
      case "call":
        return this.call(n, at);
      case "attribute": {
        const object = kid(n, "object");
        this.envRead(n, undefined, at);
        this.link(n, at, "references");
        if (object !== undefined && object.type !== "identifier") this.visit(object, at, undefined);
        return;
      }
      case "subscript":
        this.envRead(n, undefined, at);
        break;
      case "identifier":
        return this.link(n, at, "references");
      case "keyword_argument": {
        const value = kid(n, "value");
        if (value !== undefined) this.visit(value, at, undefined);
        return;
      }
      case "assignment": {
        const left = kid(n, "left");
        // Writing to a name is no use of it.
        for (const k of n.kids) if (k !== left || !/^(?:identifier|attribute|pattern_list)$/.test(k.type)) if (k.type !== "type") this.visit(k, this.constant(left, at), undefined);
        return;
      }
      case "type":
      case "import_statement":
      case "import_from_statement":
      case "string_content":
      case "global_statement":
      case "nonlocal_statement":
        return;
    }
    for (const k of n.kids) this.visit(k, at, owner);
  }

  /** What a module-level constant is made from belongs to the constant. */
  private constant(left: Syn | undefined, at: Where): Where {
    if (left?.type !== "identifier" || at.owner !== this.out.fileUri) return at;
    const decl = this.module.decls.get(textOf(this.src, left));
    return decl?.kind === "value" ? { ...at, owner: decl.uri } : at;
  }

  /** `n` is the definition, `span` includes its decorators. */
  private define(n: Syn, at: Where, owner: Decl | undefined, marks: string[], span: Syn): string {
    const label = kid(n, "name");
    if (label === undefined) return at.owner;
    const name = textOf(this.src, label);
    const decl = this.module.symbols.get(n);
    const isClass = n.type === "class_definition";
    const uri = decl?.uri ?? (at.owner.includes("#") ? `${at.owner}.${name}` : `py://${this.module.file}#${name}`);
    this.out.node(uri, name, isClass ? "class" : decl === undefined ? "nested_function" : owner !== undefined ? "method" : "function", { line: span.line, endLine: n.endLine });
    const inside = kid(n, "body");
    if (isClass) {
      if (decl !== undefined) {
        this.inherits(decl, n);
        this.table(decl, n);
      }
      for (const k of kid(n, "superclasses")?.kids ?? []) this.visit(k, { ...at, owner: uri }, undefined);
      // Names of a class body are not visible inside its methods.
      if (inside !== undefined) this.body(inside, { owner: uri, env: at.env }, decl);
      return uri;
    }
    const vars = new Map<string, Local>();
    const env: Env = {
      scope: at.env.scope,
      self: owner ?? at.env.self,
      local: (key) => vars.get(key) ?? at.env.local?.(key),
    };
    bindLocals(this.module, n, { ...env, self: owner }, vars, marks);
    if (inside !== undefined) {
      for (const k of statements(inside)) {
        const nested = k.type === "decorated_definition" ? kid(k, "definition") ?? k : k;
        const key = kid(nested, "name");
        if (key === undefined || !/^(?:function|class)_definition$/.test(nested.type)) continue;
        const inner = textOf(this.src, key);
        vars.set(inner, {
          env,
          entity: {
            name: inner, uri: `${uri}.${inner}`, kind: nested.type === "class_definition" ? "type" : "function", scope: env.scope,
            members: new Map(), bases: [],
          },
        });
      }
    }
    for (const p of kid(n, "parameters")?.kids ?? []) {
      const value = kid(p, "value");
      if (value !== undefined) this.visit(value, { ...at, owner: uri }, undefined);
    }
    if (inside !== undefined) this.body(inside, { owner: uri, env }, undefined);
    return uri;
  }

  private inherits(decl: Decl, n: Syn): void {
    const { resolver } = this.modules;
    for (const base of resolver.bases(decl)) {
      this.out.edge(decl.uri, base.uri, "extends", n, 0.95);
      for (const m of decl.members.values()) {
        const up = m.kind === "function" && !/^__\w+__$/.test(m.name) ? resolver.member(base, m.name) : undefined;
        // A call through the base type can land here.
        if (up?.kind === "function") this.out.edge(up.uri, m.uri, "dispatches", n, 0.7);
      }
    }
  }

  private call(n: Syn, at: Where): void {
    const fn = kid(n, "function");
    const args = kid(n, "arguments");
    if (fn === undefined) return;
    this.envRead(fn, args, at);
    this.link(fn, at, "calls");
    const object = fn.type === "attribute" ? kid(fn, "object") : fn.type === "identifier" ? undefined : fn;
    if (object !== undefined && object.type !== "identifier") this.visit(object, at, undefined);
    if (args !== undefined) this.visit(args, at, undefined);
  }

  private link(n: Syn, at: Where, kind: "calls" | "references"): void {
    const expr = toExpr(this.src, n);
    if (expr === undefined || (expr.k !== "id" && expr.k !== "member")) return;
    let found: Entity | undefined;
    if (expr.k === "member" && expr.object.k === "id" && expr.object.name === "super()") {
      const self = at.env.self;
      for (const base of self === undefined ? [] : this.modules.resolver.bases(self)) found ??= this.modules.resolver.member(base, expr.name);
    } else found = this.modules.resolver.entity(expr, at.env);
    if (found === undefined || "module" in found || found.uri === at.owner) return;
    if (found.kind === "value" && (kind === "calls" || found.owner === undefined)) return;
    const name = n.type === "attribute" ? kid(n, "attribute") ?? n : n;
    this.out.edge(at.owner, found.uri, kind, name, 0.9);
  }

  private envRead(n: Syn, args: Syn | undefined, at: Where): void {
    const text = textOf(this.src, n);
    const literal = (s: Syn | undefined): string | undefined => (s?.type === "string" ? /^["']+(\w+)["']+$/.exec(textOf(this.src, s))?.[1] : undefined);
    if (args !== undefined && /^(?:os\.)?(?:getenv|environ\.get)$/.test(text)) {
      const name = literal(args.kids[0]);
      if (name !== undefined) this.env.push({ name, line: n.line, owner: at.owner, required: false });
    } else if (n.type === "subscript" && /^(?:os\.)?environ$/.test(textOf(this.src, kid(n, "value") ?? n))) {
      const name = literal(kid(n, "subscript"));
      const written = /^\]\s*=[^=]/.test(this.src.slice(n.end - 1, n.end + 4));
      if (name !== undefined && !written) this.env.push({ name, line: n.line, owner: at.owner, required: true });
    }
  }

  /** `__tablename__ = "orders"` with `Column` or `mapped_column` attributes. */
  private table(decl: Decl, n: Syn): void {
    const columns: MappedTable["columns"] = [];
    let table: string | undefined;
    let line = n.line;
    const literal = (s: Syn | undefined): string | undefined => (s?.type === "string" ? textOf(this.src, s).replace(/^\w*["']+|["']+$/g, "") : undefined);
    for (const s of statements(kid(n, "body") ?? n)) {
      const assignment = s.type === "expression_statement" ? kidOf(s, "assignment") : undefined;
      const left = assignment === undefined ? undefined : kid(assignment, "left");
      if (assignment === undefined || left === undefined) continue;
      const name = textOf(this.src, left);
      const right = kid(assignment, "right");
      if (name === "__tablename__") {
        table = literal(right);
        line = s.line;
      } else if (right?.type === "call" && /(?:^|\.)(?:Column|mapped_column)$/.test(textOf(this.src, kid(right, "function") as Syn))) {
        columns.push({ name: literal(kid(right, "arguments")?.kids[0]) ?? name, line: s.line });
      } else if (right === undefined && /^(?:\w+\.)?Mapped\[\s*(?:Optional\[)?\s*(?:str|int|bool|float|bytes|(?:\w+\.)?(?:date|datetime|time|Decimal|UUID))\b/.test(textOf(this.src, kid(assignment, "type") ?? left))) {
        columns.push({ name, line: s.line });
      }
    }
    if (table !== undefined) this.out.edges.push(...mappedTableEdges({ sourceUri: decl.uri, table, line, columns }));
  }

  /** Every string that holds a query, wherever it is written. */
  private queries(n: Syn, inDatabaseCall: boolean): void {
    if (n.type === "string" || n.type === "concatenated_string") {
      let text = "";
      let end = n.start;
      const read = (s: Syn): void => {
        for (const k of s.kids) {
          if (k.type === "string") read(k);
          else if (k.type === "string_content" || k.type === "interpolation") {
            // Keep line breaks between the parts so later lines keep their numbers.
            text += this.src.slice(end, k.start).replace(/[^\n]/g, "");
            text += k.type === "interpolation" ? HOLE + textOf(this.src, k).replace(/[^\n]/g, "") : textOf(this.src, k);
            end = k.end;
          }
        }
      };
      read(n);
      if (looksLikeSql(text, inDatabaseCall)) this.out.edges.push(...queryEdges(text, { sourceUri: this.out.ownerAt(n.line), line: n.line, confidence: 0.92 }));
      return;
    }
    const callee = n.type === "call" ? kid(n, "function") : undefined;
    const name = callee === undefined ? "" : /\w+$/.exec(textOf(this.src, callee))?.[0] ?? "";
    const args = callee === undefined ? undefined : kid(n, "arguments");
    for (const k of n.kids) this.queries(k, k === args ? DATABASE_CALL.test(name) : inDatabaseCall && n.type !== "lambda");
  }
}
