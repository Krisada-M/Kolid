import type { CanonicalEdge, CanonicalNode } from "@kolid/kernel/graph-types";
import { Emitter, kid, kidOf, parseSource, type Decl, type Entity, type Env, type Expr, type Local, type Ref, type Syn } from "@kolid/syntax";
import { genericsOf, method, pathExpr, symbolUri, textOf, toExpr, toRef, type Crates, type Module } from "./crate.js";

/** Bindings so far, innermost first; `let x = x.f()` reads the outer `x`. */
interface Scope {
  name: string;
  local: Local;
  outer?: Scope | undefined;
}

interface Where {
  owner: string;
  module: Module;
  self?: Decl | undefined;
  scope?: Scope | undefined;
  generics?: Map<string, Ref | undefined> | undefined;
}

const KINDS: Readonly<Record<string, string>> = {
  struct_item: "struct", union_item: "struct", enum_item: "enum", trait_item: "trait", type_item: "type_alias",
  const_item: "const", static_item: "const",
};
/** Closures given to these take one element of the receiver first. */
const PER_ELEMENT = /^(?:map|for_each|filter|filter_map|flat_map|any|all|find|find_map|position|inspect|and_then|map_or|map_or_else|is_some_and|is_ok_and|partition|take_while|skip_while|try_for_each|max_by_key|min_by_key|sort_by_key|sort_by|retain|then)$/;

export function linkRustFile(path: string, src: string, crates: Crates): { nodes: CanonicalNode[]; edges: CanonicalEdge[]; out: Emitter } {
  const root = crates.open(path, src);
  const walk = new RustWalk(path, src, crates);
  const module = crates.moduleAt(path);
  if (module !== undefined) walk.items(root.kids, { owner: walk.out.fileUri, module });
  const seen = new Set<string>();
  for (const l of crates.linkedFiles(path)) {
    if (!seen.has(l.file)) walk.out.edge(walk.out.fileUri, `file://${l.file}`, "imports", l, 0.95);
    seen.add(l.file);
  }
  return { nodes: walk.out.nodes, edges: walk.out.edges, out: walk.out };
}

class RustWalk {
  readonly out: Emitter;

  constructor(
    path: string,
    private src: string,
    private readonly crates: Crates,
  ) {
    this.out = new Emitter(`file://${path}`);
  }

  private text(n: Syn | undefined): string {
    return n === undefined ? "" : textOf(this.src, n);
  }

  items(items: readonly Syn[], at: Where): void {
    for (const n of items) this.item(n, at);
  }

  private item(n: Syn, at: Where): void {
    const { module } = at;
    const label = kid(n, "name");
    const name = this.text(label);
    const uri = symbolUri(module.file, module.prefix, name);
    const kind = KINDS[n.type];
    if (n.type === "mod_item") {
      const child = this.crates.moduleAt(module.children.get(name) ?? "");
      const body = kid(n, "body");
      if (body !== undefined && child !== undefined) this.items(body.kids, { owner: this.out.fileUri, module: child });
      else if (child !== undefined) this.out.edge(this.out.fileUri, `file://${child.file}`, "imports", n, 0.95);
      return;
    }
    if (n.type === "function_item" || n.type === "function_signature_item") {
      this.function(n, uri, name, "function", at);
      return;
    }
    if (n.type === "impl_item") {
      this.implementation(n, at);
      return;
    }
    if (kind === undefined) return;
    this.out.node(uri, name, kind, n);
    const inside: Where = { ...at, owner: uri, generics: genericsOf(this.src, n) };
    if (n.type === "trait_item") {
      const decl = module.decls.get(name);
      for (const base of decl === undefined ? [] : this.crates.resolver.bases(decl)) this.out.edge(uri, base.uri, "extends", n, 0.95);
      this.members(kid(n, "body"), name, { ...inside, self: decl });
      return;
    }
    if (n.type === "enum_item" || n.type === "struct_item" || n.type === "union_item" || n.type === "type_item") {
      for (const k of n.kids) if (k !== label) this.typeUse(k, inside);
      return;
    }
    this.typeUse(kid(n, "type"), inside);
    const value = kid(n, "value");
    if (value !== undefined) this.visit(value, inside);
  }

  private members(body: Syn | undefined, type: string, at: Where): void {
    for (const m of body?.kids ?? []) {
      const name = this.text(kid(m, "name"));
      if (m.type === "function_item" || m.type === "function_signature_item") {
        this.function(m, symbolUri(at.module.file, at.module.prefix, `${type}.${name}`), name, "method", at);
      } else if (m.type === "const_item") {
        const value = kid(m, "value");
        if (value !== undefined) this.visit(value, at);
      }
    }
  }

  private implementation(n: Syn, at: Where): void {
    const written = toRef(this.src, kid(n, "type"));
    if (written === undefined) return;
    const generics = genericsOf(this.src, n);
    const inside: Where = { ...at, generics };
    const type = this.crates.resolver.resolve(written, this.env(inside))?.decl;
    const label = written.name.slice(written.name.lastIndexOf(":") + 1);
    const trait = this.crates.resolver.resolve(toRef(this.src, kid(n, "trait")), this.env(inside))?.decl;
    if (trait !== undefined && trait.uri !== "") {
      this.out.edge(type?.uri ?? symbolUri(at.module.file, at.module.prefix, label), trait.uri, "implements", n, 0.95);
      for (const m of kid(n, "body")?.kids ?? []) {
        const name = this.text(kid(m, "name"));
        const up = m.type === "function_item" ? this.crates.resolver.member(trait, name) : undefined;
        // A call through the trait can land here.
        if (up !== undefined) this.out.edge(up.uri, symbolUri(at.module.file, at.module.prefix, `${label}.${name}`), "dispatches", m, 0.7);
      }
    }
    this.members(kid(n, "body"), label, { ...inside, self: type, owner: type?.uri ?? at.owner });
  }

  private function(n: Syn, uri: string, name: string, kind: string, at: Where): void {
    this.out.node(uri, name, kind, n);
    const own = genericsOf(this.src, n);
    const inside: Where = { ...at, owner: uri, scope: undefined, generics: own === undefined ? at.generics : new Map([...(at.generics ?? []), ...own]) };
    const typed = this.parameters(n, inside);
    this.typeUse(kid(n, "return_type"), inside);
    const body = kid(n, "body");
    if (body !== undefined) this.visit(body, typed);
  }

  private parameters(fn: Syn, at: Where): Where {
    let inside = at;
    for (const p of kid(fn, "parameters")?.kids ?? []) {
      const env = this.env(at);
      if (p.type === "self_parameter" || this.text(kid(p, "pattern")) === "self") {
        inside = this.bind(inside, "self", { type: { name: "Self", args: [] }, env });
      } else if (p.type === "parameter") {
        const type = toRef(this.src, kid(p, "type"));
        this.typeUse(kid(p, "type"), at);
        inside = this.pattern(inside, kid(p, "pattern"), type === undefined ? undefined : { k: "typed", type }, env);
      } else inside = this.pattern(inside, p, undefined, env);
    }
    return inside;
  }

  private bind(at: Where, name: string, local: Local): Where {
    return { ...at, scope: { name, local, outer: at.scope } };
  }

  private env(at: Where): Env {
    return {
      scope: at.module.id,
      self: at.self,
      generics: at.generics,
      local: (name) => {
        for (let s = at.scope; s !== undefined; s = s.outer) if (s.name === name) return s.local;
        return undefined;
      },
    };
  }

  /** Place of `k` among the parts of a tuple; `_` leaves no node of its own. */
  private position(p: Syn, k: Syn): number {
    let commas = 0;
    let from = p.start;
    for (const before of p.kids) {
      if (before.start >= k.start) break;
      commas += this.src.slice(from, before.start).split(",").length - 1;
      from = before.end;
    }
    return commas + this.src.slice(from, k.start).split(",").length - 1;
  }

  /** Binds the names of a pattern matched against `init`, which is read in `env`. */
  private pattern(at: Where, p: Syn | undefined, init: Expr | undefined, env: Env): Where {
    if (p === undefined) return at;
    switch (p.type) {
      case "identifier": {
        const name = this.text(p);
        // A capitalised name in a pattern is a constant or a variant.
        return /^[A-Z]/.test(name) ? at : this.bind(at, name, { init, env });
      }
      case "shorthand_field_identifier":
        return this.bind(at, this.text(p), { init, env });
      case "mut_pattern":
      case "ref_pattern":
      case "reference_pattern":
      case "match_pattern":
      case "or_pattern": {
        const inner = p.kids.find((k) => k.type !== "mutable_specifier" && k.field !== "condition");
        return this.pattern(at, inner, init, env);
      }
      case "captured_pattern":
        return p.kids.reduce((next, k) => this.pattern(next, k, init, env), at);
      case "tuple_pattern":
        return p.kids.reduce((next, k) => this.pattern(next, k, init === undefined ? undefined : { k: "item", value: init, index: this.position(p, k) }, env), at);
      case "slice_pattern":
        return p.kids.reduce((next, k) => this.pattern(next, k, init === undefined ? undefined : { k: "element", value: init }, env), at);
      case "tuple_struct_pattern": {
        const type = this.text(kid(p, "type"));
        const parts = p.kids.filter((k) => k.field !== "type");
        if (/^(?:Some|Ok)$/.test(type)) return this.pattern(at, parts[0], init === undefined ? undefined : method(init, "unwrap"), env);
        if (type === "Err") return parts.reduce((next, k) => this.pattern(next, k, undefined, env), at);
        return parts.reduce((next, k) => this.pattern(next, k, { k: "member", object: pathExpr(type), name: String(this.position(p, k)) }, env), at);
      }
      case "struct_pattern": {
        const type = pathExpr(this.text(kid(p, "type")));
        let next = at;
        for (const f of p.kids) {
          if (f.type !== "field_pattern") continue;
          const name = kid(f, "name");
          if (name === undefined) continue;
          next = this.pattern(next, kid(f, "pattern") ?? { ...name, type: "shorthand_field_identifier" }, { k: "member", object: type, name: this.text(name) }, env);
        }
        return next;
      }
      default:
        return at;
    }
  }

  /** Walks `n` and returns the scope after it. */
  private visit(n: Syn, at: Where): Where {
    switch (n.type) {
      case "block":
      case "unsafe_block":
      case "async_block":
      case "if_expression":
      case "while_expression":
      case "match_arm":
      case "loop_expression": {
        let inside = at;
        if (n.type === "block") {
          for (const k of n.kids) {
            if (k.type !== "function_item") continue;
            // A function inside a function is known in the whole block.
            const name = this.text(kid(k, "name"));
            const entity: Decl = { name, uri: `${at.owner}.${name}`, kind: "function", scope: at.module.id, members: new Map(), bases: [], type: toRef(this.src, kid(k, "return_type")) };
            inside = this.bind(inside, name, { entity, env: this.env(at) });
          }
        }
        for (const k of n.kids) {
          // What `if let` binds is not seen by `else`.
          if (k.type === "else_clause") this.visit(k, at);
          else inside = this.visit(k, inside);
        }
        return at;
      }
      case "function_item": {
        const name = this.text(kid(n, "name"));
        this.function(n, `${at.owner}.${name}`, name, "nested_function", at);
        return at;
      }
      case "let_declaration": {
        const value = kid(n, "value");
        const written = kid(n, "type");
        this.typeUse(written, at);
        if (value !== undefined) this.visit(value, at);
        const alternative = kid(n, "alternative");
        if (alternative !== undefined) this.visit(alternative, at);
        const type = toRef(this.src, written);
        const known = type !== undefined && type.name !== "" && !type.args.some((a) => a.name === "" || a.name === "_");
        return this.pattern(at, kid(n, "pattern"), known ? { k: "typed", type } : toExpr(this.src, value), this.env(at));
      }
      case "let_condition": {
        const value = kid(n, "value");
        if (value !== undefined) this.visit(value, at);
        return this.pattern(at, kid(n, "pattern"), toExpr(this.src, value), this.env(at));
      }
      case "let_chain": {
        let inside = at;
        for (const k of n.kids) inside = this.visit(k, inside);
        return inside;
      }
      case "for_expression": {
        const value = kid(n, "value");
        if (value !== undefined) this.visit(value, at);
        const items = toExpr(this.src, value);
        const inside = this.pattern(at, kid(n, "pattern"), items === undefined ? undefined : { k: "element", value: method(items, "into_iter") }, this.env(at));
        const body = kid(n, "body");
        if (body !== undefined) this.visit(body, inside);
        return at;
      }
      case "match_expression": {
        const value = kid(n, "value");
        if (value !== undefined) this.visit(value, at);
        const subject = toExpr(this.src, value);
        for (const arm of kid(n, "body")?.kids ?? []) {
          const pattern = kid(arm, "pattern");
          let inside = this.pattern(at, pattern, subject, this.env(at));
          const condition = pattern === undefined ? undefined : kid(pattern, "condition");
          if (condition !== undefined) inside = this.visit(condition, inside);
          const result = kid(arm, "value");
          if (result !== undefined) this.visit(result, inside);
        }
        return at;
      }
      case "closure_expression":
        this.closure(n, at, undefined);
        return at;
      case "call_expression":
        this.call(n, at);
        return at;
      case "macro_invocation":
        this.macro(n, at);
        return at;
      case "struct_expression": {
        const name = kid(n, "name");
        this.typeUse(name, at);
        for (const f of kid(n, "body")?.kids ?? []) {
          if (f.type === "field_initializer") {
            const value = kid(f, "value");
            if (value !== undefined) this.visit(value, at);
          } else if (f.type !== "shorthand_field_initializer") f.kids.forEach((k) => this.visit(k, at));
        }
        return at;
      }
      case "field_expression": {
        const value = kid(n, "value");
        if (value !== undefined && value.type !== "identifier") this.visit(value, at);
        return at;
      }
      case "identifier":
      case "scoped_identifier":
        this.link(n, at, "references");
        return at;
      case "const_item":
      case "static_item": {
        const value = kid(n, "value");
        if (value !== undefined) this.visit(value, at);
        const type = toRef(this.src, kid(n, "type"));
        return this.bind(at, this.text(kid(n, "name")), { type, env: this.env(at) });
      }
      case "type_cast_expression": {
        this.typeUse(kid(n, "type"), at);
        const value = kid(n, "value");
        if (value !== undefined) this.visit(value, at);
        return at;
      }
      case "use_declaration":
      case "attribute_item":
      case "struct_item":
      case "enum_item":
      case "impl_item":
      case "label":
      case "lifetime":
        return at;
      case "type_arguments":
        this.typeUse(n, at);
        return at;
    }
    for (const k of n.kids) this.visit(k, at);
    return at;
  }

  private closure(n: Syn, at: Where, element: { init: Expr; env: Env } | undefined): void {
    let inside = at;
    (kid(n, "parameters")?.kids ?? []).forEach((p, i) => {
      const written = p.type === "parameter" ? toRef(this.src, kid(p, "type")) : undefined;
      const given = i === 0 ? element : undefined;
      inside = this.pattern(inside, p.type === "parameter" ? kid(p, "pattern") : p, written !== undefined ? { k: "typed", type: written } : given?.init, written !== undefined ? this.env(at) : given?.env ?? this.env(at));
    });
    const body = kid(n, "body");
    if (body !== undefined) this.visit(body, inside);
  }

  private call(n: Syn, at: Where): void {
    const raw = kid(n, "function");
    const args = kid(n, "arguments");
    const fn = raw?.type === "generic_function" ? kid(raw, "function") : raw;
    if (raw?.type === "generic_function") this.typeUse(kid(raw, "type_arguments"), at);
    if (fn === undefined) return;
    if (/^(?:identifier|scoped_identifier|field_expression)$/.test(fn.type)) {
      this.link(fn, at, "calls");
      const value = fn.type === "field_expression" ? kid(fn, "value") : undefined;
      if (value !== undefined && value.type !== "identifier") this.visit(value, at);
    } else this.visit(fn, at);
    const receiver = fn.type === "field_expression" && PER_ELEMENT.test(this.text(kid(fn, "field"))) ? toExpr(this.src, kid(fn, "value")) : undefined;
    for (const k of args?.kids ?? []) {
      if (k.type === "closure_expression" && receiver !== undefined) this.closure(k, at, { init: { k: "element", value: method(receiver, "into_iter") }, env: this.env(at) });
      else this.visit(k, at);
    }
  }

  /** Most macros take expressions; their arguments are read as if passed to a function. */
  private macro(n: Syn, at: Where): void {
    const tree = kidOf(n, "token_tree");
    if (tree === undefined || tree.end - tree.start > 20_000) return;
    const inner = this.src.slice(tree.start + 1, tree.end - 1).replace(/;/g, ",");
    if (!inner.includes("(")) return;
    const head = "fn m(){f(";
    const text = `${head}${inner})}`;
    const root = parseSource("rust", "macro", text);
    const before = this.src;
    const move = (s: Syn): Syn => ({
      ...s, line: s.line + tree.line - 1, endLine: s.endLine + tree.line - 1, col: s.line === 1 ? s.col - head.length + tree.col : s.col, kids: s.kids.map(move),
    });
    const call = root.kids[0]?.kids.find((k) => k.type === "block")?.kids[0];
    const args = call === undefined ? undefined : kid(call.type === "call_expression" ? call : (call.kids[0] ?? call), "arguments");
    if (args === undefined) return;
    this.src = text;
    try {
      for (const k of args.kids) this.visit(move(k), at);
    } finally {
      this.src = before;
    }
  }

  private link(n: Syn, at: Where, kind: "calls" | "references"): void {
    const expr = toExpr(this.src, n);
    if (expr === undefined || (expr.k !== "id" && expr.k !== "member")) return;
    const found: Entity | undefined = this.crates.resolver.entity(expr, this.env(at));
    if (found === undefined || "module" in found || found.uri === at.owner || found.uri === "") return;
    if (found.kind === "value" && (kind === "calls" || found.owner !== undefined)) return;
    // A variant has no symbol of its own; its enum does.
    const isVariant = found.kind === "function" && found.owner !== undefined && found.owner.members.get(found.name) === found && /^[A-Z]/.test(found.name);
    const target = isVariant ? (found.owner as Decl) : found;
    if (target.uri === at.owner) return;
    this.out.edge(at.owner, target.uri, isVariant ? "references" : kind, kid(n, "field") ?? kid(n, "name") ?? n, 0.9);
  }

  private typeUse(n: Syn | undefined, at: Where): void {
    if (n === undefined) return;
    if (n.type === "type_identifier" || n.type === "scoped_type_identifier") {
      const type = this.crates.resolver.resolve(toRef(this.src, n), this.env(at))?.decl;
      if (type !== undefined && type.uri !== "" && type.uri !== at.owner) this.out.edge(at.owner, type.uri, "references", n, 0.9);
      return;
    }
    for (const k of n.kids) this.typeUse(k, at);
  }
}
