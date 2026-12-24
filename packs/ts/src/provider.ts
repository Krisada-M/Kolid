import type {
  CanonicalEdge,
  CanonicalNode,
  DomainExtractContext,
  DomainProvider,
  ExtractedFileResult,
  ModuleRefContext,
  RepoFiles,
  UnresolvedRefInput,
} from "@kolid/kernel/graph-types";
import { mappedTableEdges } from "@kolid/pack-sql/orm";
import { HOLE, looksLikeSql, queryEdges } from "@kolid/pack-sql/query";
import { boundaryUses } from "./boundaries.js";
import {
  isFunctionValue,
  patternNames,
  readModule,
  textOf,
  toExpr,
  toTypeRef,
  unwrap,
  type Decl,
  type Expr,
  type ModuleModel,
  type TypeRef,
} from "./module-model.js";
import { diskFiles, kid, kidOf, loadGrammars, parseSource, type Syn } from "@kolid/syntax";
import { clearTsAliasCache, resolveTsImportPath, tsPathAliasesFor } from "./tsconfig-paths.js";
import { ELEMENT_CALLBACKS, TypeResolver, type Env, type Local } from "./type-resolver.js";
import { clearWorkspaceCache } from "./workspace-resolver.js";

const TS_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"] as const;

const isSource = (path: string): boolean => TS_EXTS.some((ext) => path.endsWith(ext));
const makeFileUri = (relPath: string): string => `file://${relPath}`;
const makeSymbolUri = (relPath: string, name: string): string => `ts://${relPath}#${name}`;

const DATABASE_CALL = /^(sql|query|queryRow|execute|exec|raw|unsafe|prepare|one|oneOrNone|many|manyOrNone|none|any|\$(query|execute)Raw(Unsafe)?)$/i;

/** Module models of one file view (the worktree, or one commit's tree). */
class ModuleSet {
  private readonly models = new Map<string, ModuleModel | undefined>();
  private readonly paths = new Map<string, string | undefined>();
  readonly resolver = new TypeResolver(
    (file) => this.model(file),
    (from, specifier) => this.resolve(from, specifier),
  );

  constructor(
    private readonly repoRoot: string,
    private readonly files: RepoFiles,
  ) {}

  resolve(from: string, specifier: string): string | undefined {
    const key = `${from}\0${specifier}`;
    if (!this.paths.has(key)) {
      const aliases = tsPathAliasesFor(this.repoRoot, from, this.files);
      this.paths.set(key, resolveTsImportPath(this.repoRoot, from, specifier, aliases, this.files));
    }
    return this.paths.get(key);
  }

  add(file: string, text: string): { root: Syn; model: ModuleModel } {
    const root = parseSource(/\.[mc]?ts$/.test(file) ? "typescript" : "tsx", file, text);
    const model = readModule(text, root);
    this.models.set(file, model);
    return { root, model };
  }

  model(file: string): ModuleModel | undefined {
    if (!this.models.has(file)) {
      const text = isSource(file) ? this.files.read(file)?.replaceAll("\r\n", "\n") : undefined;
      if (text === undefined) this.models.set(file, undefined);
      else this.add(file, text);
    }
    return this.models.get(file);
  }

  /** Names `file` exports, through any depth of `export *`. */
  exportedNames(file: string, seen = new Set<string>()): Set<string> {
    const names = new Set<string>();
    const model = this.model(file);
    if (model === undefined || seen.has(file)) return names;
    seen.add(file);
    for (const name of model.exports.keys()) if (name !== "default") names.add(name);
    for (const r of model.reexports) {
      if (r.exported !== undefined) names.add(r.exported);
      else {
        const target = this.resolve(file, r.specifier);
        if (target !== undefined) for (const name of this.exportedNames(target, seen)) names.add(name);
      }
    }
    return names;
  }

  /** Symbol for export `name` of `file`: its declaration, or the barrel alias that re-exports it. */
  exportUri(file: string, name: string, fallback = name): string {
    const model = this.model(file);
    const local = model?.exports.get(name);
    if (local !== undefined) return makeSymbolUri(file, local);
    const aliased = model?.reexports.some((r) => r.exported === name) === true;
    return makeSymbolUri(file, name === "default" && !aliased ? fallback : name);
  }
}

export class TsDomainProvider implements DomainProvider {
  readonly id = "ts";
  readonly extensions = TS_EXTS;
  private readonly sets = new WeakMap<RepoFiles, ModuleSet>();

  constructor() {
    // One provider lives for one index/reconcile run: a long-lived server must re-read
    // tsconfig paths, workspace manifests and module models on the next one.
    clearTsAliasCache();
    clearWorkspaceCache();
  }

  canHandle(relativePath: string): boolean {
    return isSource(relativePath);
  }

  resolveModule(ctx: ModuleRefContext): string | undefined {
    const files = ctx.files ?? diskFiles(ctx.repoRoot);
    const aliases = tsPathAliasesFor(ctx.repoRoot, ctx.relativePath, files);
    return resolveTsImportPath(ctx.repoRoot, ctx.relativePath, ctx.specifier, aliases, files);
  }

  async extract(ctx: DomainExtractContext): Promise<ExtractedFileResult> {
    await loadGrammars("typescript", "tsx");
    const files = ctx.files ?? diskFiles(ctx.repoRoot);
    let modules = this.sets.get(files);
    if (modules === undefined) this.sets.set(files, (modules = new ModuleSet(ctx.repoRoot, files)));
    const text = ctx.sourceText.replaceAll("\r\n", "\n");
    const { root, model } = modules.add(ctx.relativePath, text);
    const walk = new FileWalk(ctx.relativePath, text, model, modules);
    walk.run(root);
    return {
      relativePath: ctx.relativePath,
      domainId: this.id,
      parseStatus: "ok",
      nodes: walk.nodes,
      edges: walk.edges,
      unresolvedRefs: walk.unresolvedRefs,
      objectMembers: [],
    };
  }
}

/** A name bound inside a function: a value, or a nested function with its own symbol. */
type Binding = Local & { uri?: string | undefined };

interface Scope {
  vars: Map<string, Binding>;
  parent?: Scope | undefined;
}

interface Where {
  /** Symbol that calls found here belong to. */
  owner: string;
  self?: string | undefined;
  scope?: Scope | undefined;
  /** Written return type of the enclosing function, for `return (c) => ...`. */
  returns?: Local["contextual"];
}

function lookup(scope: Scope | undefined, name: string): Binding | undefined {
  for (let s = scope; s !== undefined; s = s.parent) {
    const found = s.vars.get(name);
    if (found !== undefined) return found;
  }
  return undefined;
}

class FileWalk {
  readonly nodes: CanonicalNode[] = [];
  readonly edges: CanonicalEdge[] = [];
  readonly unresolvedRefs: UnresolvedRefInput[] = [];
  private readonly fileUri: string;
  private readonly spans: Array<{ uri: string; start: number; end: number }> = [];
  private readonly resolver: TypeResolver;

  constructor(
    private readonly file: string,
    private readonly src: string,
    private readonly model: ModuleModel,
    private readonly modules: ModuleSet,
  ) {
    this.fileUri = makeFileUri(file);
    this.resolver = modules.resolver;
  }

  run(root: Syn): void {
    this.moduleEdges();
    for (const decl of this.model.decls.values()) this.declarationNode(decl);
    for (const n of root.kids) this.topLevel(n);
    this.queries(root, false);
    this.edges.push(...boundaryUses(this.src, root, (line) => this.ownerAt(line)));
  }

  private node(uri: string, name: string, kind: string, n: Syn, confidence = 0.95): void {
    this.spans.push({ uri, start: n.line, end: n.endLine });
    this.nodes.push({ symbolUri: uri, name, kind, startLine: n.line, endLine: n.endLine, provenance: "ast_syntax", confidence });
  }

  private edge(sourceUri: string, targetUri: string, kind: string, at: Syn | number, confidence: number): void {
    const line = typeof at === "number" ? at : at.line;
    const col = typeof at === "number" ? undefined : at.col;
    this.edges.push({ sourceUri, targetUri, kind, line, col, provenance: "ast_syntax", confidence });
  }

  private moduleEdges(): void {
    for (const { specifier, line, typeOnly } of this.model.importedModules) {
      const target = this.modules.resolve(this.file, specifier);
      if (target !== undefined) this.edge(this.fileUri, makeFileUri(target), typeOnly === true ? "imports_type" : "imports", line, 0.95);
    }
    for (const r of this.model.reexports) {
      const target = this.modules.resolve(this.file, r.specifier);
      if (target === undefined) continue;
      if (r.imported === "*") {
        this.edge(this.fileUri, makeFileUri(target), "reexports", r.line, 0.9);
        // Symbol-level edges let reverse impact pass through wildcard barrels.
        for (const name of r.exported === undefined ? this.modules.exportedNames(target) : []) {
          this.edge(makeSymbolUri(this.file, name), this.modules.exportUri(target, name), "reexports", r.line, 0.9);
        }
      } else if (r.exported !== undefined) {
        this.edge(makeSymbolUri(this.file, r.exported), this.modules.exportUri(target, r.imported), "reexports", r.line, 0.95);
      }
    }
  }

  private declarationNode(decl: Decl): void {
    const uri = makeSymbolUri(this.file, decl.name);
    this.node(uri, decl.name, decl.kind, decl.node);
    for (const m of decl.members.values()) {
      if (m.callable && !m.name.startsWith("(")) this.node(makeSymbolUri(this.file, `${decl.name}.${m.name}`), m.name, "method", m.node);
    }
    if (decl.kind !== "class" && decl.kind !== "interface") return;

    const here = { file: this.file };
    for (const [refs, kind] of [[decl.bases, "extends"], [decl.implemented, "implements"]] as const) {
      for (const ref of refs) {
        const base = this.resolver.resolveType(ref, here);
        if (base?.file !== undefined) this.edge(uri, makeSymbolUri(base.file, base.name), kind, decl.node, 0.95);
      }
    }
    // A call through the base type can land here, so changing this member affects those callers.
    for (const parent of this.resolver.parents({ file: this.file, decl })) {
      for (const m of decl.members.values()) {
        if (!m.callable || m.name === "constructor") continue;
        const up = this.resolver.member({ file: parent.file, name: parent.decl.name, args: [] }, m.name);
        if (up?.member.callable !== true) continue;
        this.edge(makeSymbolUri(up.file, `${up.owner}.${m.name}`), makeSymbolUri(this.file, `${decl.name}.${m.name}`), "dispatches", m.node, 0.7);
      }
    }
  }

  private topLevel(n: Syn): void {
    if (n.type === "import_statement") return;
    if (n.type === "export_statement") {
      if (kid(n, "source") !== undefined || kidOf(n, "export_clause") !== undefined) return;
      const decl = kid(n, "declaration");
      if (decl !== undefined) {
        for (const k of n.kids) if (k.type === "decorator") this.visit(k, { owner: this.ownerOf(decl) });
        return this.topLevel(decl);
      }
      const value = kid(n, "value");
      const owner = this.model.decls.has("default") ? makeSymbolUri(this.file, "default") : this.fileUri;
      if (value !== undefined && value.type !== "identifier") this.declared(value, owner, "default", undefined);
      return;
    }
    if (n.type === "lexical_declaration" || n.type === "variable_declaration") {
      for (const d of n.kids) {
        const name = kid(d, "name");
        const value = kid(d, "value");
        if (value === undefined) continue;
        const text = name?.type === "identifier" ? textOf(this.src, name) : undefined;
        const owner = text !== undefined && this.model.decls.has(text) ? makeSymbolUri(this.file, text) : this.fileUri;
        this.declared(value, owner, text, this.contextual(toTypeRef(this.src, kid(d, "type"))));
      }
      return;
    }
    this.declared(n, this.ownerOf(n), undefined, undefined);
  }

  private ownerOf(n: Syn): string {
    const name = kid(n, "name");
    const text = name === undefined ? undefined : textOf(this.src, name);
    return text !== undefined && this.model.decls.has(text) ? makeSymbolUri(this.file, text) : this.fileUri;
  }

  /** Walks a declaration's body, giving class and object-literal methods their own symbols. */
  private declared(node: Syn, owner: string, name: string | undefined, context: Local["contextual"]): void {
    const n = unwrap(node);
    const label = name ?? (kid(n, "name") === undefined ? undefined : textOf(this.src, kid(n, "name") as Syn));
    const isClass = /^(class|class_declaration|abstract_class_declaration)$/.test(n.type);
    if (label !== undefined && this.model.decls.has(label) && (isClass || n.type === "object")) {
      const members = this.model.decls.get(label)?.members;
      const body = isClass ? kid(n, "body") : n;
      for (const k of isClass ? n.kids : []) if (k !== body && !/^(class_heritage|type_identifier|identifier)$/.test(k.type)) this.visit(k, { owner });
      for (const k of isClass ? n.kids.filter((c) => c.type === "class_heritage") : []) {
        // `extends mixin(Base)` is a call; a plain name is already an `extends` edge.
        for (const c of k.kids) for (const v of c.kids) if (v.type === "call_expression") this.visit(v, { owner });
      }
      for (const m of body?.kids ?? []) {
        const key = kid(m, "name") ?? kid(m, "key");
        const text = key === undefined ? undefined : textOf(this.src, key).replace(/^["']|["']$/g, "");
        const own = text !== undefined && members?.get(text)?.callable === true;
        this.member(m, { owner: own ? makeSymbolUri(this.file, `${label}.${text}`) : owner, self: label });
      }
      return;
    }
    if (isFunctionValue(n)) this.functionBody(n, { owner }, context);
    else this.visit(n, { owner });
  }

  private member(m: Syn, at: Where): void {
    if (m.type === "method_definition") this.functionBody(m, at, undefined);
    else for (const k of m.kids) if (k.field !== "name" && k.field !== "key") this.visit(k, at);
  }

  private env(at: Where): Env {
    return { file: this.file, self: at.self, local: (name) => lookup(at.scope, name) };
  }

  private contextual(ref: TypeRef | undefined, file = this.file): Local["contextual"] {
    return ref === undefined ? undefined : { ref, file };
  }

  private bind(scope: Scope, pattern: Syn | undefined, local: Local): void {
    if (pattern === undefined) return;
    if (pattern.type === "identifier") {
      scope.vars.set(textOf(this.src, pattern), local);
      return;
    }
    if (pattern.type === "assignment_pattern") return this.bind(scope, pattern.kids[0], local);
    const whole = local.init?.k === "await" ? local.init.value : local.init;
    if (pattern.type === "array_pattern" && whole?.k === "tuple") {
      pattern.kids.forEach((p, i) => this.bind(scope, p, { init: whole.items[i], env: local.env }));
      return;
    }
    if (pattern.type !== "object_pattern") {
      for (const name of patternNames(this.src, pattern)) scope.vars.set(name, { env: local.env });
      return;
    }
    // `const { api } = this` reads a property of whatever is on the right.
    const holder = "\0object";
    const env: Env = { ...local.env, local: (n) => (n === holder ? local : local.env.local?.(n)) };
    for (const p of pattern.kids) {
      const target = p.type === "pair_pattern" ? p.kids[1] : p.type === "object_assignment_pattern" ? p.kids[0] : p;
      const key = p.type === "pair_pattern" ? p.kids[0] : target;
      if (target === undefined || key === undefined) continue;
      const init: Expr = { k: "member", object: { k: "id", name: holder }, name: textOf(this.src, key) };
      if (/^(identifier|shorthand_property_identifier_pattern)$/.test(target.type)) scope.vars.set(textOf(this.src, target), { init, env });
      else for (const name of patternNames(this.src, target)) scope.vars.set(name, { env });
    }
  }

  private functionBody(fn: Syn, at: Where, context: Local["contextual"]): void {
    const scope: Scope = { vars: new Map(), parent: at.scope };
    const inside: Where = { ...at, scope };
    const env = this.env(inside);
    const signature = context === undefined ? undefined : this.resolver.signature(context.ref, context.file);

    const single = kid(fn, "parameter");
    const params = single !== undefined ? [single] : (kid(fn, "parameters")?.kids ?? []);
    params.filter((p) => !/^this\b/.test(textOf(this.src, p))).forEach((p, i) => {
      const type = toTypeRef(this.src, kid(p, "type"));
      const expected = signature?.fn.params[i];
      this.bind(scope, single ?? kid(p, "pattern") ?? p, {
        type,
        init: type === undefined ? (this.elementParam?.at === fn && i === 0 ? this.elementParam.init : toExpr(this.src, kid(p, "value"))) : undefined,
        contextual: expected === undefined || signature === undefined ? undefined : { ref: expected, file: signature.file },
        env: this.elementParam?.at === fn && i === 0 ? this.elementParam.env : env,
      });
      for (const k of p.kids) if (k.field === "value" || k.type === "decorator") this.visit(k, inside);
    });
    if (fn.type === "function_expression") {
      const own = kid(fn, "name");
      if (own !== undefined) scope.vars.set(textOf(this.src, own), { env });
    }

    const written = toTypeRef(this.src, kid(fn, "return_type"));
    inside.returns = written !== undefined ? this.contextual(written) : this.contextual(signature?.fn.returns, signature?.file);
    for (const k of fn.kids) if (k.type === "decorator") this.visit(k, at);
    const body = kid(fn, "body");
    if (body === undefined) return;
    if (body.type === "statement_block") this.visit(body, inside);
    else this.value(body, inside, inside.returns);
  }

  /** Element type for the callback of `list.map((x) => ...)`, set just before its body is walked. */
  private elementParam: { at: Syn; init: Expr; env: Env } | undefined;

  private value(node: Syn, at: Where, context: Local["contextual"]): void {
    const n = unwrap(node);
    if (isFunctionValue(n)) this.functionBody(n, at, context);
    else this.visit(n, at);
  }

  private block(n: Syn, at: Where): Where {
    const scope: Scope = { vars: new Map(), parent: at.scope };
    const inside: Where = { ...at, scope };
    const env = this.env(inside);
    for (const k of n.kids) {
      const name = kid(k, "name");
      if (/^(generator_)?function_declaration$/.test(k.type) && name !== undefined) {
        this.nested(scope, textOf(this.src, name), k, at, env);
      } else if (/^(lexical|variable)_declaration$/.test(k.type)) {
        for (const d of k.kids) {
          const id = kid(d, "name");
          const value = kid(d, "value");
          const fn = value === undefined ? undefined : unwrap(value);
          if (id?.type === "identifier" && isFunctionValue(fn)) this.nested(scope, textOf(this.src, id), d, at, env);
          else this.bind(scope, id, { type: toTypeRef(this.src, kid(d, "type")), init: toExpr(this.src, value), env });
        }
      } else if (/^(abstract_)?class_declaration$/.test(k.type) && name !== undefined) {
        scope.vars.set(textOf(this.src, name), { env });
      }
    }
    return inside;
  }

  /** A named function inside another gets a symbol, while its calls still count for the outer one. */
  private nested(scope: Scope, name: string, n: Syn, at: Where, env: Env): void {
    const uri = at.owner.includes("#") ? `${at.owner}.${name}` : makeSymbolUri(this.file, name);
    if (!this.nodes.some((k) => k.symbolUri === uri)) this.node(uri, name, "nested_function", n, 0.9);
    scope.vars.set(name, { env, uri });
  }

  private visit(n: Syn, at: Where): void {
    switch (n.type) {
      case "statement_block":
      case "switch_body": {
        const inside = this.block(n, at);
        for (const k of n.kids) this.visit(k, inside);
        return;
      }
      case "lexical_declaration":
      case "variable_declaration":
        for (const d of n.kids) {
          const value = kid(d, "value");
          if (value !== undefined) this.value(value, at, this.contextual(toTypeRef(this.src, kid(d, "type"))));
        }
        return;
      case "for_statement":
      case "for_in_statement": {
        const scope: Scope = { vars: new Map(), parent: at.scope };
        const inside: Where = { ...at, scope };
        const env = this.env(inside);
        const left = kid(n, "left");
        const right = toExpr(this.src, kid(n, "right"));
        const ofLoop = left !== undefined && /\bof\b/.test(this.src.slice(left.end, kid(n, "right")?.start ?? left.end));
        this.bind(scope, left, { init: ofLoop && right !== undefined ? { k: "element", value: right } : undefined, env: this.env(at) });
        const init = kid(n, "initializer");
        for (const d of init?.kids ?? []) {
          this.bind(scope, kid(d, "name"), { type: toTypeRef(this.src, kid(d, "type")), init: toExpr(this.src, kid(d, "value")), env });
        }
        for (const k of n.kids) if (k !== left) this.visit(k, inside);
        return;
      }
      case "catch_clause": {
        const scope: Scope = { vars: new Map(), parent: at.scope };
        this.bind(scope, kid(n, "parameter"), { env: this.env(at) });
        for (const k of n.kids) if (k.field !== "parameter") this.visit(k, { ...at, scope });
        return;
      }
      case "return_statement":
        if (n.kids[0] !== undefined) this.value(n.kids[0], at, at.returns);
        return;
      case "function_declaration":
      case "generator_function_declaration":
      case "arrow_function":
      case "function_expression":
      case "generator_function":
      case "method_definition":
        return this.functionBody(n, at, undefined);
      case "class":
      case "class_declaration":
      case "abstract_class_declaration":
        // A class inside a function has no symbol of its own, so `this` is unknown within it.
        for (const k of n.kids) if (k.field !== "name") this.visit(k, { ...at, self: undefined });
        return;
      case "call_expression":
        return this.call(n, at);
      case "new_expression": {
        const callee = kid(n, "constructor");
        if (callee !== undefined) this.linkCall(callee, at);
        for (const k of n.kids) if (k !== callee && k.type !== "type_arguments") this.visit(k, at);
        return;
      }
      case "jsx_opening_element":
      case "jsx_self_closing_element": {
        const name = kid(n, "name");
        if (name !== undefined && /^[A-Z]|\./.test(textOf(this.src, name))) this.linkCall(name, at, "renders");
        for (const k of n.kids) if (k !== name) this.visit(k, at);
        return;
      }
      case "member_expression": {
        const object = kid(n, "object");
        if (object !== undefined) this.visit(object, at);
        return;
      }
      case "identifier":
      case "shorthand_property_identifier":
        return this.reference(n, at);
      case "jsx_closing_element":
      case "type_annotation":
      case "type_arguments":
      case "type_parameters":
      case "interface_declaration":
      case "type_alias_declaration":
      case "enum_declaration":
        return;
      default:
        for (const k of n.kids) this.visit(k, at);
    }
  }

  private call(n: Syn, at: Where): void {
    const raw = kid(n, "function");
    const args = kid(n, "arguments");
    const callee = raw === undefined ? undefined : unwrap(raw);
    if (callee?.type === "import") {
      const spec = args?.kids[0];
      const target = spec?.type === "string" ? this.modules.resolve(this.file, textOf(this.src, spec).slice(1, -1)) : undefined;
      if (target !== undefined) this.edge(at.owner, makeFileUri(target), "imports", n, 0.9);
    } else if (callee !== undefined) this.linkCall(callee, at);

    const expr = toExpr(this.src, callee);
    const env = this.env(at);
    const target = expr === undefined ? undefined : this.resolver.target(expr, env);
    const params = target === undefined ? undefined : "decl" in target ? target.decl.params : target.member.params;
    if (args?.type !== "arguments") {
      if (args !== undefined) this.visit(args, at);
      return;
    }
    args.kids.forEach((arg, i) => {
      if (isFunctionValue(unwrap(arg)) && target === undefined && expr?.k === "member" && ELEMENT_CALLBACKS.has(expr.name) && i === 0) {
        this.elementParam = { at: unwrap(arg), init: { k: "element", value: expr.object }, env };
      }
      // `import("./x").then((m) => m.run())`
      if (i === 0 && expr?.k === "member" && expr.name === "then" && expr.object.k === "module" && isFunctionValue(unwrap(arg))) {
        this.elementParam = { at: unwrap(arg), init: expr.object, env };
      }
      this.value(arg, at, target === undefined ? undefined : this.contextual(params?.[i], target.file));
    });
  }

  private linkCall(node: Syn, at: Where, kind: "calls" | "renders" = "calls"): void {
    const n = unwrap(node);
    if (n.type === "identifier") return this.linkName(n, at, kind);
    if (n.type === "super") {
      const base = this.resolver.target({ k: "super" }, this.env(at));
      if (base !== undefined && "decl" in base) this.edge(at.owner, makeSymbolUri(base.file, base.decl.name), kind, n, 0.9);
      return;
    }
    if (n.type !== "member_expression") return this.visit(n, at);
    const object = kid(n, "object");
    const property = kid(n, "property");
    if (object !== undefined && object.type !== "identifier") this.visit(object, at);
    const expr = toExpr(this.src, n);
    if (expr?.k !== "member" || property === undefined) return;

    // `ns.fn()` on `import * as ns`
    if (expr.object.k === "id" && lookup(at.scope, expr.object.name) === undefined) {
      const imp = this.model.imports.get(expr.object.name);
      const module = imp?.imported === "*" ? this.modules.resolve(this.file, imp.specifier) : undefined;
      if (module !== undefined) {
        if (this.resolver.exported(module, expr.name) !== undefined) {
          this.edge(at.owner, this.modules.exportUri(module, expr.name), kind, property, 0.9);
        }
        return;
      }
    }
    const found = this.resolver.target(expr, this.env(at));
    if (found === undefined) return;
    if ("decl" in found) this.edge(at.owner, makeSymbolUri(found.file, found.decl.name), kind, property, 0.85);
    else if (found.member.callable) {
      this.edge(at.owner, makeSymbolUri(found.file, `${found.owner}.${found.member.name}`), kind, property, 0.85);
    }
  }

  /** Links a bare name. Names bound by a parameter or local variable never link to a module symbol. */
  private linkName(n: Syn, at: Where, kind: string): void {
    const name = textOf(this.src, n);
    const local = lookup(at.scope, name);
    if (local !== undefined) {
      if (local.uri !== undefined) return this.edge(at.owner, local.uri, kind, n, 0.9);
      const found = this.resolver.target({ k: "id", name }, this.env(at));
      if (found !== undefined && "decl" in found) this.edge(at.owner, makeSymbolUri(found.file, found.decl.name), kind, n, 0.9);
      return;
    }
    const decl = this.model.decls.get(name);
    if (decl !== undefined) {
      const uri = makeSymbolUri(this.file, name);
      if (uri !== at.owner) this.edge(at.owner, uri, kind, n, 0.9);
      return;
    }
    const imp = this.model.imports.get(name);
    if (imp === undefined) return;
    const target = this.modules.resolve(this.file, imp.specifier);
    if (target !== undefined) {
      const uri = imp.imported === "*" ? makeFileUri(target) : this.modules.exportUri(target, imp.imported, name);
      this.edge(at.owner, uri, kind, n, 0.9);
    } else if (!imp.specifier.startsWith("node:") && kind !== "references") {
      const tail = imp.imported === "default" || imp.imported === "*" ? name : imp.imported;
      this.unresolvedRefs.push({ sourceUri: at.owner, targetName: `${imp.specifier}#${tail}`, nameTail: tail, line: n.line, col: n.col });
    }
  }

  /** A function or class used as a value: `app.use(handler)`. */
  private reference(n: Syn, at: Where): void {
    const name = textOf(this.src, n);
    if (lookup(at.scope, name) !== undefined) return;
    const found = this.resolver.entity(this.file, name);
    if (found === undefined || "module" in found) return;
    if (found.decl.kind === "function" || found.decl.kind === "class") this.linkName(n, at, "references");
  }

  private ownerAt(line: number): string {
    let best = { uri: this.fileUri, size: Number.POSITIVE_INFINITY };
    for (const s of this.spans) {
      if (s.start <= line && line <= s.end && s.end - s.start < best.size) best = { uri: s.uri, size: s.end - s.start };
    }
    return best.uri;
  }

  /** `pgTable("orders", { totalCents: integer("total_cents").notNull() })` */
  private drizzleTable(call: Syn, args: Syn): void {
    const literal = (n: Syn | undefined): string | undefined =>
      n?.type === "string" ? textOf(this.src, n).slice(1, -1) : undefined;
    const table = literal(args.kids[0]);
    let shape = args.kids[1];
    // `pgTable("t", (t) => ({ id: t.serial() }))`
    if (shape?.type === "arrow_function") shape = kidOf(kid(shape, "body") ?? shape, "object");
    if (table === undefined || shape?.type !== "object") return;
    const columns = shape.kids.flatMap((pair) => {
      const key = pair.type === "pair" ? kid(pair, "key") : undefined;
      let value = key === undefined ? undefined : kid(pair, "value");
      if (key === undefined || value === undefined) return [];
      // The column builder is the innermost call of the chain.
      for (let inner: Syn | undefined = value; inner !== undefined; ) {
        if (inner.type === "call_expression") value = inner;
        inner = kid(inner, inner.type === "call_expression" ? "function" : "object");
      }
      if (value.type !== "call_expression") return [];
      const given = literal(kid(value, "arguments")?.kids[0]);
      const name = given ?? (key.type === "string" ? textOf(this.src, key).slice(1, -1) : textOf(this.src, key));
      if (given !== undefined || !/[A-Z]/.test(name)) return [{ name, line: pair.line }];
      // Without a name the column is the key, or its snake_case when the client is set up that way.
      const snake = name.replace(/([A-Z])/g, "_$1").toLowerCase();
      return [name, snake].map((n) => ({ name: n, line: pair.line, certain: false }));
    });
    this.edges.push(...mappedTableEdges({ sourceUri: this.ownerAt(call.line), table, line: call.line, columns }));
  }

  /** Every string or template that holds a query, wherever it is written. */
  private queries(n: Syn, inDatabaseCall: boolean): void {
    if (n.type === "string" || n.type === "template_string") {
      let text = textOf(this.src, n);
      for (const k of [...n.kids].reverse()) {
        if (k.type !== "template_substitution") continue;
        const inner = textOf(this.src, k).replace(/[^\n]/g, "");
        text = text.slice(0, k.start - n.start) + HOLE + inner + text.slice(k.end - n.start);
      }
      const sql = text.slice(1, -1);
      if (looksLikeSql(sql, inDatabaseCall)) {
        this.edges.push(...queryEdges(sql, { sourceUri: this.ownerAt(n.line), line: n.line, confidence: 0.92 }));
      }
      return;
    }
    const callee = n.type === "call_expression" ? kid(n, "function") : undefined;
    const name = callee === undefined ? "" : /[\w$]+$/.exec(textOf(this.src, callee))?.[0] ?? "";
    const args = callee === undefined ? undefined : kid(n, "arguments");
    if (args !== undefined && /^(?:pg|mysql|sqlite)Table$|^table$/.test(name)) this.drizzleTable(n, args);
    for (const k of n.kids) this.queries(k, k === args ? DATABASE_CALL.test(name) : inDatabaseCall && n.type !== "arrow_function");
  }
}
