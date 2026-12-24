import { declarationsOnly } from "./brief.js";
import type { RepoFiles } from "@kolid/kernel/graph-types";
import { kid, kidOf, NominalResolver, parseSource, type Decl, type Entity, type Env, type Expr, type Ref, type Syn, type Type } from "@kolid/syntax";

interface Use {
  /** Path segments, without the bound name for a glob. */
  path: string[];
  line: number;
}

export interface Module {
  /** File path, followed by the names of inline modules. */
  id: string;
  file: string;
  /** Symbol prefix of inline modules. */
  prefix: string;
  parent?: string | undefined;
  root: string;
  decls: Map<string, Decl>;
  children: Map<string, string>;
  uses: Map<string, Use>;
  globs: Use[];
  /** What functions of this file bring in for themselves, unseen by other files. */
  inner: { uses: Map<string, Use>; globs: Use[] };
}

interface Implementation {
  scope: string;
  type: Ref;
  trait?: Ref | undefined;
  generics?: Map<string, Ref | undefined> | undefined;
  members: Decl[];
  /** `type Target` of a `Deref`, whose members the type lends. */
  target?: Ref | undefined;
}

export const textOf = (src: string, n: Syn): string => src.slice(n.start, n.end);
const directoryOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const join = (...parts: string[]): string => parts.filter((p) => p !== "").join("/");

/** Pointers whose target is used as if it were the value. */
const TRANSPARENT = /^(?:Box|Arc|Rc|Pin|Cow|MutexGuard|RwLockReadGuard|RwLockWriteGuard|RefMut|Ref|ManuallyDrop|Lazy|LazyLock|LazyCell)$/;
const UNKNOWN: Ref = { name: "", args: [] };

export function toRef(src: string, n: Syn | undefined): Ref | undefined {
  if (n === undefined) return undefined;
  switch (n.type) {
    case "type_identifier":
    case "identifier":
    case "scoped_type_identifier":
    case "scoped_identifier":
    case "self":
      return { name: textOf(src, n).replace(/\s+/g, "").replace(/::<.*>$/s, ""), args: [] };
    case "reference_type":
    case "pointer_type":
      return toRef(src, kid(n, "type"));
    case "generic_type":
    case "generic_type_with_turbofish": {
      const base = toRef(src, kid(n, "type"));
      if (base === undefined) return undefined;
      const written = kid(n, "type_arguments")?.kids ?? [];
      const args = written.filter((a) => a.type !== "lifetime" && a.type !== "type_binding").map((a) => toRef(src, a) ?? UNKNOWN);
      const short = base.name.slice(base.name.lastIndexOf(":") + 1);
      if (TRANSPARENT.test(short)) return args[0];
      const bound = written.find((a) => a.type === "type_binding");
      if (/^(?:Iterator|IntoIterator|DoubleEndedIterator|ExactSizeIterator|Stream)$/.test(short) && bound !== undefined) return { name: "list", args: [toRef(src, kid(bound, "type")) ?? UNKNOWN] };
      if (short === "Future" && bound !== undefined) return toRef(src, kid(bound, "type"));
      return { name: base.name, args };
    }
    case "array_type":
      return { name: "list", args: [toRef(src, kid(n, "element")) ?? UNKNOWN] };
    case "tuple_type":
      return { name: "()", args: n.kids.map((k) => toRef(src, k) ?? UNKNOWN) };
    case "abstract_type":
    case "dynamic_type":
      return toRef(src, kid(n, "trait"));
    case "function_type": {
      return { name: "fn", args: [toRef(src, kid(n, "return_type")) ?? UNKNOWN] };
    }
    case "bounded_type":
    case "trait_bounds":
    case "higher_ranked_trait_bound":
      return bounds(src, n);
    default:
      return undefined;
  }
}

/** `A + B`: a value with the methods of each. */
function bounds(src: string, n: Syn): Ref | undefined {
  const parts = n.kids.filter((k) => k.type !== "lifetime" && k.type !== "removed_trait_bound").flatMap((k) => toRef(src, k) ?? []);
  const real = parts.filter((p) => !/^(?:Send|Sync|Unpin|Clone|Copy|Debug|Sized|Default|Eq|PartialEq|Hash|Display)$/.test(p.name));
  return real.length <= 1 ? real[0] ?? parts[0] : { name: "+", args: real };
}

export function genericsOf(src: string, n: Syn): Map<string, Ref | undefined> | undefined {
  const found = new Map<string, Ref | undefined>();
  for (const p of kid(n, "type_parameters")?.kids ?? []) {
    const name = kid(p, "name");
    if (p.type === "type_parameter" && name !== undefined) found.set(textOf(src, name), toRef(src, kid(p, "bounds")));
  }
  for (const w of kidOf(n, "where_clause")?.kids ?? []) {
    const left = kid(w, "left");
    if (left !== undefined && found.has(textOf(src, left))) found.set(textOf(src, left), toRef(src, kid(w, "bounds")));
  }
  return found.size === 0 ? undefined : found;
}

/** `a::b::C` as members of one another. */
export function pathExpr(path: string): Expr {
  const parts = path.replace(/\s+/g, "").replace(/::<[^>]*>/g, "").split("::").filter((p) => p !== "");
  return parts.slice(1).reduce<Expr>((object, name) => ({ k: "member", object, name }), { k: "id", name: parts[0] ?? "" });
}

export const method = (object: Expr, name: string): Expr => ({ k: "call", callee: { k: "member", object, name } });

export function toExpr(src: string, n: Syn | undefined): Expr | undefined {
  if (n === undefined) return undefined;
  switch (n.type) {
    case "identifier":
    case "self":
      return { k: "id", name: textOf(src, n) };
    case "scoped_identifier": {
      const path = kid(n, "path");
      const name = kid(n, "name");
      if (name === undefined) return undefined;
      if (path?.type === "bracketed_type") {
        // `<S as Trait>::f`
        const type = toRef(src, kid(path.kids[0] ?? path, "type") ?? path.kids[0]);
        return type === undefined ? undefined : { k: "member", object: pathExpr(type.name), name: textOf(src, name) };
      }
      return pathExpr(textOf(src, n));
    }
    case "field_expression": {
      const object = toExpr(src, kid(n, "value"));
      const name = kid(n, "field");
      return object === undefined || name === undefined ? undefined : { k: "member", object, name: textOf(src, name) };
    }
    case "generic_function":
      return toExpr(src, kid(n, "function"));
    case "call_expression": {
      const fn = kid(n, "function");
      const arg = kid(n, "arguments")?.kids[0];
      const name = fn === undefined ? "" : textOf(src, fn).replace(/\s+/g, "");
      // `Arc::new(x)` is used as `x`; `Some(x)` and `Ok(x)` wrap it.
      if (/^(?:\w+::)*(?:Box|Arc|Rc|Pin|Cell|RefCell|Mutex|RwLock)::(?:new|clone|pin|from)$/.test(name) || /^(?:Some|Ok)$/.test(name)) return toExpr(src, arg);
      const callee = toExpr(src, fn);
      return callee === undefined ? undefined : { k: "call", callee };
    }
    case "struct_expression": {
      const type = toRef(src, kid(n, "name"));
      return type === undefined ? undefined : { k: "typed", type };
    }
    case "type_cast_expression": {
      const type = toRef(src, kid(n, "type"));
      return type === undefined ? undefined : { k: "typed", type };
    }
    case "try_expression": {
      const value = toExpr(src, n.kids[0]);
      return value === undefined ? undefined : method(value, "unwrap");
    }
    case "index_expression": {
      const value = toExpr(src, n.kids[0]);
      return value === undefined ? undefined : n.kids[1]?.type === "range_expression" ? value : { k: "element", value };
    }
    case "await_expression":
    case "parenthesized_expression":
    case "unary_expression":
      return toExpr(src, n.kids[0]);
    case "reference_expression":
      return toExpr(src, kid(n, "value"));
    case "closure_expression":
      return { k: "typed", type: { name: "fn", args: [toRef(src, kid(n, "return_type")) ?? UNKNOWN] } };
    case "block": {
      const last = n.kids.at(-1);
      return last === undefined || /_(?:statement|item|declaration)$/.test(last.type) ? undefined : toExpr(src, last);
    }
    default:
      return undefined;
  }
}

/** A name in the graph: inline modules and types joined with dots. */
export const symbolUri = (file: string, prefix: string, name: string): string => `rust://${file}#${prefix}${name}`;

export function readItems(src: string, items: readonly Syn[], module: Module, sink: { modules: Module[]; impls: Implementation[] }): void {
  const { file, prefix, id: scope } = module;
  const declare = (name: string, kind: Decl["kind"], more: Partial<Decl> = {}): Decl => ({
    name, uri: symbolUri(file, prefix, name), kind, scope, members: new Map(), bases: [], ...more,
  });
  const fields = (owner: Decl, body: Syn | undefined): void => {
    const add = (name: string, type: Syn | undefined): void => {
      owner.members.set(name, declare(`${owner.name}.${name}`, "value", { name, type: toRef(src, type), owner: owner.kind === "type" ? owner : owner.owner, generics: owner.generics }));
    };
    if (body?.type === "field_declaration_list") {
      for (const f of body.kids) if (kid(f, "name") !== undefined) add(textOf(src, kid(f, "name") as Syn), kid(f, "type"));
    } else if (body?.type === "ordered_field_declaration_list") {
      body.kids.filter((k) => k.field === "type").forEach((k, i) => add(String(i), k));
    }
  };
  const functionDecl = (n: Syn, name: string, more: Partial<Decl>): Decl =>
    declare(name, "function", { type: toRef(src, kid(n, "return_type")), generics: genericsOf(src, n), ...more });
  const associated = (body: Syn | undefined, type: string): Decl[] =>
    (body?.kids ?? []).flatMap((k) => {
      const label = kid(k, "name");
      if (label === undefined) return [];
      const name = textOf(src, label);
      if (k.type === "function_item" || k.type === "function_signature_item") return [functionDecl(k, `${type}.${name}`, { name })];
      if (k.type === "const_item") return [declare(`${type}.${name}`, "value", { name, type: toRef(src, kid(k, "type")) })];
      return [];
    });

  items.forEach((n, at) => {
    const label = kid(n, "name");
    const name = label === undefined ? "" : textOf(src, label);
    switch (n.type) {
      case "use_declaration":
        readUse(src, kid(n, "argument"), [], module);
        break;
      case "extern_crate_declaration": {
        const alias = kid(n, "alias");
        module.uses.set(alias === undefined ? name : textOf(src, alias), { path: [name], line: n.line });
        break;
      }
      case "mod_item": {
        const body = kid(n, "body");
        if (body === undefined) {
          const attribute = items[at - 1];
          const path = attribute?.type === "attribute_item" ? /\bpath\s*=\s*"([^"]+)"/.exec(textOf(src, attribute))?.[1] : undefined;
          module.children.set(name, path === undefined ? "" : join(directoryOf(file), path));
          break;
        }
        const inner: Module = {
          id: `${scope}::${name}`, file, prefix: `${prefix}${name}.`, parent: scope, root: module.root,
          decls: new Map(), children: new Map(), uses: new Map(), globs: [], inner: { uses: new Map(), globs: [] },
        };
        module.children.set(name, inner.id);
        sink.modules.push(inner);
        readItems(src, body.kids, inner, sink);
        break;
      }
      case "struct_item":
      case "union_item": {
        const decl = declare(name, "type", { generics: genericsOf(src, n) });
        fields(decl, kid(n, "body"));
        module.decls.set(name, decl);
        break;
      }
      case "enum_item": {
        const decl = declare(name, "type", { generics: genericsOf(src, n) });
        for (const v of kid(n, "body")?.kids ?? []) {
          const key = kid(v, "name");
          if (key === undefined) continue;
          const variant = textOf(src, key);
          const body = kid(v, "body");
          // A variant is a value of its enum, or a function that makes one.
          const inner = declare(`${name}.${variant}`, body?.type === "ordered_field_declaration_list" ? "function" : "value", { name: variant, owner: decl, type: { name: "Self", args: [] } });
          fields(inner, body);
          decl.members.set(variant, inner);
        }
        module.decls.set(name, decl);
        break;
      }
      case "trait_item": {
        const supers = toRef(src, kid(n, "bounds"));
        const decl = declare(name, "type", { abstract: true, generics: genericsOf(src, n), bases: supers === undefined ? [] : supers.name === "+" ? supers.args : [supers] });
        for (const m of associated(kid(n, "body"), name)) decl.members.set(m.name, Object.assign(m, { owner: decl }));
        module.decls.set(name, decl);
        break;
      }
      case "impl_item": {
        const type = toRef(src, kid(n, "type"));
        if (type === undefined) break;
        sink.impls.push({
          scope, type, trait: toRef(src, kid(n, "trait")), generics: genericsOf(src, n),
          target: (kid(n, "body")?.kids ?? []).filter((k) => k.type === "type_item" && textOf(src, kid(k, "name") ?? k) === "Target").map((k) => toRef(src, kid(k, "type")))[0],
          members: associated(kid(n, "body"), type.name.slice(type.name.lastIndexOf(":") + 1)),
        });
        break;
      }
      case "function_item":
      case "function_signature_item":
        module.decls.set(name, functionDecl(n, name, {}));
        break;
      case "const_item":
      case "static_item": {
        const init = toExpr(src, kid(n, "value"));
        module.decls.set(name, declare(name, "value", { type: toRef(src, kid(n, "type")), value: init === undefined ? undefined : () => ({ expr: init, env: { scope } }) }));
        break;
      }
      case "type_item":
        module.decls.set(name, declare(name, "alias", { type: toRef(src, kid(n, "type")) }));
        break;
      case "foreign_mod_item":
        readItems(src, kid(n, "body")?.kids ?? [], module, sink);
        break;
    }
    if (/^(?:function|impl|trait)_item$/.test(n.type)) nestedUses(src, n, module);
  });
}

/** What `readItems` finds of these in a file whose bodies were left out. */
function addNestedUses(src: string, items: readonly Syn[], module: Module, moduleAt: (id: string) => Module | undefined): void {
  for (const n of items) {
    if (/^(?:function|impl|trait)_item$/.test(n.type)) nestedUses(src, n, module);
    const name = n.type === "mod_item" ? kid(n, "name") : undefined;
    const body = name === undefined ? undefined : kid(n, "body");
    const inner = body === undefined || name === undefined ? undefined : moduleAt(`${module.id}::${textOf(src, name)}`);
    if (body !== undefined && inner !== undefined) addNestedUses(src, body.kids, inner, moduleAt);
  }
}

function nestedUses(src: string, n: Syn, module: Module): void {
  for (const k of n.kids) {
    if (k.type === "use_declaration") {
      const { uses, globs } = module.inner;
      const own = { uses: new Map<string, Use>(), globs };
      readUse(src, kid(k, "argument"), [], own);
      for (const [name, use] of own.uses) if (!uses.has(name)) uses.set(name, use);
    } else if (/^(?:block|declaration_list|function_item|expression_statement|if_expression|match_expression|match_block|match_arm|else_clause|loop_expression|while_expression|for_expression)$/.test(k.type)) nestedUses(src, k, module);
  }
}

function readUse(src: string, n: Syn | undefined, before: readonly string[], module: Pick<Module, "uses" | "globs">): void {
  if (n === undefined) return;
  const path = (p: Syn | undefined): string[] => [...before, ...(p === undefined ? [] : textOf(src, p).replace(/\s+/g, "").split("::").filter((s) => s !== ""))];
  const bind = (name: string, to: string[]): void => void module.uses.set(name, { path: to.at(-1) === "self" && to.length > 1 ? to.slice(0, -1) : to, line: n.line });
  switch (n.type) {
    case "scoped_use_list": {
      const base = path(kid(n, "path"));
      for (const k of kid(n, "list")?.kids ?? []) readUse(src, k, base, module);
      return;
    }
    case "use_list":
      for (const k of n.kids) readUse(src, k, before, module);
      return;
    case "use_as_clause":
      return bind(textOf(src, kid(n, "alias") ?? n), path(kid(n, "path")));
    case "use_wildcard":
      module.globs.push({ path: path(n.kids[0]), line: n.line });
      return;
    default: {
      const full = path(n);
      const last = full.at(-1) === "self" ? full.at(-2) : full.at(-1);
      if (last !== undefined) bind(last, full);
    }
  }
}

const SAME_WRAPPER = /^(?:as_ref|as_mut|as_deref|as_deref_mut|cloned|copied|clone|take|replace|ok|map_err|context|with_context|or_else|or|filter|inspect|inspect_err|as_slice|to_vec|iter|iter_mut|into_iter|rev|skip|step_by|chain|peekable|collect|drain|by_ref|filter_map_ok|skip_while|take_while|fuse|sorted|sorted_by|sorted_by_key|dedup|to_owned|borrow|borrow_mut|boxed|pin|unwrap_or_log)$/;
const ONE = /^(?:first|last|next|next_back|pop|pop_front|pop_back|front|back|front_mut|back_mut|first_mut|last_mut|get|get_mut|find|nth|peek|max_by_key|min_by_key|max_by|min_by|remove|swap_remove|insert|recv|reduce)$/;
const UNWRAP = /^(?:unwrap|expect|unwrap_or|unwrap_or_else|unwrap_or_default|unwrap_unchecked)$/;
const MAP = /(?:^|::)(?:HashMap|BTreeMap|IndexMap|FxHashMap|DashMap|AHashMap)$/;
const GUARDED = /(?:^|::)(?:Mutex|RwLock|RefCell|Cell|OnceCell|OnceLock|Weak|ArcSwap)$/;

/** Crates of one file view, each read as a whole because an `impl` may stand in any file. */
export class Crates {
  private readonly modules = new Map<string, Module | undefined>();
  private readonly loaded = new Set<string>();
  /** Crates read with all they depend on. */
  private readonly complete = new Set<string>();
  /** The file being indexed. */
  private current = "";
  private readonly texts = new Map<string, string>();
  /** Files read without their function bodies. */
  private readonly brief = new Set<string>();
  private readonly found = new Map<string, Entity | undefined>();
  private readonly names = new Map<string, Map<string, string>>();
  readonly resolver = new NominalResolver({
    separator: "::",
    lookup: (scope, name) => this.lookup(scope, name),
    child: (module, name) => this.child(module, name),
    isSelf: (name) => name === "Self",
    builtin: (receiver, name) => this.builtin(receiver, name),
    // Derived, so written nowhere.
    makes: (name) => name === "default",
  });

  constructor(private readonly files: RepoFiles) {}

  /** Tree of the file being indexed, once its crate is known. */
  open(file: string, text: string): Syn {
    const root = parseSource("rust", file, text);
    this.current = file;
    this.enterWithDependencies(this.rootOf(file));
    if (this.texts.get(file) !== text) {
      // Not part of the crate's module tree, or edited since.
      const known = this.modules.get(file);
      const sink = { modules: [] as Module[], impls: [] as Implementation[] };
      const module = this.module(file, known?.root ?? this.rootOf(file), known?.parent);
      readItems(text, root.kids, module, sink);
      this.texts.set(file, text);
      for (const m of [module, ...sink.modules]) this.modules.set(m.id, m);
      sink.impls.forEach((i) => this.attach(i));
    } else if (this.brief.has(file)) {
      const module = this.modules.get(file);
      if (module !== undefined) addNestedUses(text, root.kids, module, (id) => this.modules.get(id));
    }
    this.brief.delete(file);
    return root;
  }

  private module(file: string, root: string, parent: string | undefined): Module {
    return { id: file, file, prefix: "", parent, root, decls: new Map(), children: new Map(), uses: new Map(), globs: [], inner: { uses: new Map(), globs: [] } };
  }

  moduleAt(id: string): Module | undefined {
    return this.modules.get(id);
  }

  /**
   * Any crate a file can see may add methods to a type of another, so all are read first. Otherwise
   * links would depend on which files came before.
   */
  private enterWithDependencies(root: string): void {
    if (this.complete.has(root)) return;
    this.complete.add(root);
    let directory = directoryOf(root);
    while (directory !== "" && !this.files.isFile(join(directory, "Cargo.toml"))) directory = directoryOf(directory);
    const toml = this.files.read(join(directory, "Cargo.toml")) ?? "";
    const crates = this.cratesFor(root);
    const own = join(directory, this.libraryOf(directory));
    if (this.files.isFile(own)) this.enterWithDependencies(own);
    for (const m of toml.matchAll(/^\s*"?([\w-]+)"?\s*[.=]|^\[[\w.-]*dependencies\.([\w-]+)\]/gm)) {
      const library = crates.get((m[1] ?? m[2] ?? "").replaceAll("-", "_"));
      if (library !== undefined) this.enterWithDependencies(library);
    }
    this.enter(root);
  }

  /** Reads a crate from its root file along its `mod` items. */
  private enter(root: string): void {
    if (this.loaded.has(root)) return;
    this.loaded.add(root);
    // Reading a crate asks questions of its own, which must not count as part of the one being answered.
    const outer = this.asked;
    this.asked = undefined;
    try {
      this.readCrate(root);
    } finally {
      this.asked = outer;
    }
  }

  private readCrate(root: string): void {
    const impls: Implementation[] = [];
    const queue: Array<{ file: string; parent?: string | undefined }> = [{ file: root }];
    for (const { file, parent } of queue) {
      if (this.modules.has(file)) continue;
      const text = this.files.read(file)?.replaceAll("\r\n", "\n");
      if (text === undefined) continue;
      const module = this.module(file, root, parent);
      const sink = { modules: [] as Module[], impls };
      const brief = declarationsOnly(text);
      readItems(brief, parseSource("rust", file, brief).kids, module, sink);
      this.texts.set(file, text);
      this.brief.add(file);
      for (const m of [module, ...sink.modules]) {
        this.modules.set(m.id, m);
        for (const [name, at] of m.children) {
          if (at.includes("::")) continue;
          const child = at !== "" ? at : this.childFile(m, name);
          if (child === undefined) m.children.delete(name);
          else {
            m.children.set(name, child);
            queue.push({ file: child, parent: m.id });
          }
        }
      }
    }
    impls.forEach((i) => this.attach(i));
  }

  private attach(i: Implementation): void {
    const env: Env = { scope: i.scope, generics: i.generics };
    const type = this.resolver.resolve(i.type, env)?.decl;
    for (const m of i.members) {
      m.generics = new Map([...(i.generics ?? []), ...(m.generics ?? [])]);
      if (type === undefined) continue;
      m.owner = type;
      const before = type.members.get(m.name);
      // Of two other crates that add the same name, the choice must not depend on which was read first.
      const added = before !== undefined && this.modules.get(before.scope)?.root !== this.modules.get(type.scope)?.root;
      if (before === undefined || before.kind === "value" || (added && m.uri < before.uri)) type.members.set(m.name, m);
    }
    if (type !== undefined && i.target !== undefined) type.bases.push({ ...i.target, scope: i.scope });
    if (type !== undefined && i.trait !== undefined && !type.bases.some((b) => b.name === i.trait?.name && b.scope === i.scope)) type.bases.push({ ...i.trait, scope: i.scope });
  }

  /** Where the file of `mod name;` is. */
  private childFile(m: Module, name: string): string | undefined {
    const directory = directoryOf(m.file);
    const stem = m.file.slice(directory === "" ? 0 : directory.length + 1).replace(/\.rs$/, "");
    const own = m.root === m.file || stem === "mod" ? directory : join(directory, stem);
    const base = join(own, m.prefix.replaceAll(".", "/").replace(/\/$/, ""));
    return [join(base, `${name}.rs`), join(base, name, "mod.rs")].find((f) => this.files.isFile(f));
  }

  /** The crate root a file belongs to: a library, a binary, or the file itself for a test or example. */
  private rootOf(file: string): string {
    const known = this.modules.get(file)?.root;
    if (known !== undefined) return known;
    let directory = directoryOf(file);
    while (directory !== "" && !this.files.isFile(join(directory, "Cargo.toml"))) directory = directoryOf(directory);
    const inside = directory === "" ? file : file.slice(directory.length + 1);
    if (/^(?:tests|examples|benches)\/[^/]+\.rs$|^src\/bin\/[^/]+\.rs$|^build\.rs$|^src\/(?:lib|main)\.rs$/.test(inside)) return file;
    const library = join(directory, this.libraryOf(directory));
    if (library === file) return file;
    // The nearest `lib.rs` or `main.rs` above, wherever the manifest says sources live.
    for (let at = directoryOf(file); ; at = directoryOf(at)) {
      const found = [library, join(at, "lib.rs"), join(at, "main.rs")].find((f) => directoryOf(f) === at && this.files.isFile(f));
      if (found !== undefined) return found;
      if (at === directory || at === "") return file;
    }
  }

  private libraryOf(directory: string): string {
    const toml = this.files.read(join(directory, "Cargo.toml")) ?? "";
    return /^\[lib\][^[]*?^\s*path\s*=\s*"([^"]+)"/ms.exec(toml)?.[1]?.replace(/^(?:\.\/)+/, "") ?? "src/lib.rs";
  }

  /** Library root files of the workspace, by the name code uses for them. */
  private cratesFor(root: string): Map<string, string> {
    let own = directoryOf(root);
    while (own !== "" && !this.files.isFile(join(own, "Cargo.toml"))) own = directoryOf(own);
    const known = this.names.get(own);
    if (known !== undefined) return known;
    const found = new Map<string, string>();
    this.names.set(own, found);
    const add = (directory: string): void => {
      const toml = this.files.read(join(directory, "Cargo.toml"));
      const name = toml === undefined ? undefined : /^\[lib\][^[]*?^\s*name\s*=\s*"([^"]+)"/ms.exec(toml)?.[1] ?? /^\[package\][^[]*?^\s*name\s*=\s*"([^"]+)"/ms.exec(toml)?.[1];
      const library = join(directory, this.libraryOf(directory));
      if (name !== undefined && this.files.isFile(library)) found.set(name.replaceAll("-", "_"), library);
    };
    const relative = (base: string, path: string): string => {
      const parts = base === "" ? [] : base.split("/");
      for (const p of path.split("/")) {
        if (p === "..") parts.pop();
        else if (p !== "." && p !== "") parts.push(p);
      }
      return parts.join("/");
    };
    for (let directory = own; ; directory = directoryOf(directory)) {
      const toml = this.files.read(join(directory, "Cargo.toml")) ?? "";
      for (const m of toml.matchAll(/^\s*"?([\w-]+)"?\s*=\s*\{[^}\n]*\bpath\s*=\s*"([^"]+)"/gm)) add(relative(directory, m[2] as string));
      for (const m of toml.matchAll(/^\[[\w.-]*dependencies\.[\w-]+\][^[]*?^\s*path\s*=\s*"([^"]+)"/gms)) add(relative(directory, m[1] as string));
      for (const member of /^\s*members\s*=\s*\[([^\]]*)\]/m.exec(toml)?.[1]?.match(/"[^"]+"/g) ?? []) {
        const pattern = member.slice(1, -1);
        const star = pattern.indexOf("*");
        if (star < 0) add(relative(directory, pattern));
        else {
          const base = relative(directory, pattern.slice(0, star).replace(/[^/]*$/, ""));
          for (const name of this.files.subdirectories(base)) add(join(base, name));
        }
      }
      if (directory === "") break;
    }
    add(own);
    return found;
  }

  /**
   * Glob imports form cycles, so one question may meet itself. Within a question each module is asked
   * once. "Nothing" on the way may only mean that the question met itself, so only the answer to the
   * whole question is kept.
   */
  private once(key: string, find: () => Entity | undefined): Entity | undefined {
    if (this.found.has(key)) return this.found.get(key);
    const outermost = this.asked === undefined;
    const asked = (this.asked ??= new Set());
    if (asked.has(key)) return undefined;
    asked.add(key);
    try {
      const found = find();
      if (found !== undefined) this.found.set(key, found);
      else if (outermost) this.found.set(key, undefined);
      return found;
    } finally {
      if (outermost) this.asked = undefined;
    }
  }
  private asked: Set<string> | undefined;

  private lookup(scope: string, name: string): Entity | undefined {
    const module = this.modules.get(scope);
    if (module === undefined) return undefined;
    const { inner } = module;
    // A `use` inside a function is looked up as if it stood outside, but only for the file itself.
    const own = module.file === this.current && !module.decls.has(name) && !module.uses.has(name) && !module.children.has(name);
    const use = own ? inner.uses.get(name) : undefined;
    if (use !== undefined) return this.once(`${scope}\0inner\0${name}`, () => this.follow(module, use.path, name));
    const found = this.once(`${scope}\0${name}`, () => this.search(module, name));
    if (found !== undefined || !own || inner.globs.length === 0) return found;
    return this.once(`${scope}\0inner\0${name}`, () => this.throughGlobs(module, inner.globs, name));
  }

  private search(m: Module, name: string): Entity | undefined {
    if (name === "crate") return { module: m.root };
    if (name === "self") return { module: m.id };
    if (name === "super") return m.parent === undefined ? undefined : { module: m.parent };
    const own = this.named(m, name);
    if (own !== undefined) return own;
    const library = this.cratesFor(m.root).get(name);
    if (library === undefined) return undefined;
    this.enter(library);
    return this.modules.has(library) ? { module: library } : undefined;
  }

  private named(m: Module, name: string): Entity | undefined {
    const decl = m.decls.get(name);
    if (decl !== undefined) return decl;
    const child = m.children.get(name);
    if (child !== undefined && child !== "") return { module: child };
    const use = m.uses.get(name);
    if (use !== undefined) return this.follow(m, use.path, name);
    return this.throughGlobs(m, m.globs, name);
  }

  private throughGlobs(m: Module, globs: readonly Use[], name: string): Entity | undefined {
    for (const g of globs) {
      const target = this.follow(m, g.path, name);
      const found = target === undefined ? undefined : "module" in target ? (target.module === m.id ? undefined : this.child(target.module, name)) : target.members.get(name);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  /** `binding` is the name the path is bound to: `use a::a` must not look itself up. */
  private follow(m: Module, path: readonly string[], binding: string): Entity | undefined {
    const [head = "", ...rest] = path;
    let cur: Entity | undefined;
    if (head === binding && (m.uses.get(binding) ?? m.inner.uses.get(binding))?.path === path) {
      const library = this.cratesFor(m.root).get(head);
      if (library !== undefined) this.enter(library);
      const child = m.children.get(head);
      cur = child !== undefined ? { module: child } : library === undefined ? undefined : { module: library };
    } else cur = this.lookup(m.id, head);
    for (const part of rest) {
      if (cur === undefined) return undefined;
      cur = "module" in cur ? (part === "super" || part === "self" ? this.lookup(cur.module, part) : this.child(cur.module, part)) : cur.members.get(part);
    }
    return cur;
  }

  private child(module: string, name: string): Entity | undefined {
    const m = this.modules.get(module);
    if (m === undefined) return undefined;
    return this.once(`${module}\0child\0${name}`, () => this.named(m, name));
  }

  /** What std's wrappers and collections hand back. */
  private builtin(receiver: Type, name: string): Type | undefined {
    if (receiver.decl !== undefined) {
      // A guard, reference or already unwrapped value stands for the value itself.
      return SAME_WRAPPER.test(name) || UNWRAP.test(name) || /^(?:lock|read|write|await)$/.test(name) ? receiver : undefined;
    }
    const inner = receiver.args[0];
    if (/(?:^|::)(?:Option|Result|LockResult)$/.test(receiver.name)) {
      if (UNWRAP.test(name)) return inner;
      if (name === "ok_or" || name === "ok_or_else") return receiver;
      return SAME_WRAPPER.test(name) ? receiver : undefined;
    }
    if (GUARDED.test(receiver.name)) return /^(?:lock|read|write|borrow|borrow_mut|get|get_mut|load|load_full|upgrade|into_inner|get_or_init|as_ref|clone)$/.test(name) ? (name === "clone" ? receiver : inner) : undefined;
    if (MAP.test(receiver.name)) {
      const value = receiver.args[1];
      if (/^(?:get|get_mut|remove|insert)$/.test(name)) return { name: "Option", args: [value] };
      if (/^(?:values|values_mut|into_values)$/.test(name)) return { name: "list", args: [value] };
      if (/^(?:keys|into_keys)$/.test(name)) return { name: "list", args: [inner] };
      if (/^(?:iter|iter_mut|into_iter|drain)$/.test(name)) return { name: "list", args: [{ name: "()", args: receiver.args }] };
      return name === "clone" ? receiver : undefined;
    }
    if (receiver.args.length === 0) return UNWRAP.test(name) ? receiver : undefined;
    if (name === "enumerate") return { name: "list", args: [{ name: "()", args: [{ name: "usize", args: [] }, inner] }] };
    if (ONE.test(name)) return { name: "Option", args: [inner] };
    if (UNWRAP.test(name)) return receiver;
    return SAME_WRAPPER.test(name) ? receiver : undefined;
  }

  /** Files that the modules of `file` name in `mod` and `use`. */
  *linkedFiles(file: string): Generator<{ file: string; line: number }> {
    for (const m of this.modules.values()) {
      if (m === undefined || m.file !== file) continue;
      const uses = [...m.uses.values(), ...m.globs, ...m.inner.uses.values(), ...m.inner.globs];
      for (const use of uses.sort((a, b) => a.line - b.line)) {
        const target = this.follow(m, use.path, "");
        const at = target === undefined ? undefined : "module" in target ? this.modules.get(target.module)?.file : this.modules.get(target.scope)?.file;
        if (at !== undefined && at !== file) yield { file: at, line: use.line };
      }
    }
  }
}
