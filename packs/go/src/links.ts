import type { CanonicalEdge, CanonicalNode } from "@kolid/kernel/graph-types";
import { Emitter, kid, kidOf, type Decl, type Env, type Expr, type Local, type Ref, type Syn } from "@kolid/syntax";
import { genericsOf, receiverOf, textOf, toExpr, toRef, type Packages } from "./packages.js";

/** Declarations so far, innermost first. `x := f(x)` reads the outer `x`, so each one keeps its own. */
interface Scope {
  name: string;
  local: Local;
  outer?: Scope | undefined;
}

interface Where {
  owner: string;
  scope?: Scope | undefined;
  generics?: Map<string, Ref | undefined> | undefined;
}

export function linkGoFile(path: string, src: string, packages: Packages): { nodes: CanonicalNode[]; edges: CanonicalEdge[] } {
  const walk = new GoWalk(path, src, packages);
  walk.run(packages.add(path, src).root);
  return { nodes: walk.out.nodes, edges: walk.out.edges };
}

const list = (n: Syn | undefined): Syn[] => (n === undefined ? [] : n.type === "expression_list" ? n.kids : [n]);

class GoWalk {
  readonly out: Emitter;

  constructor(
    private readonly path: string,
    private readonly src: string,
    private readonly packages: Packages,
  ) {
    this.out = new Emitter(`file://${path}`);
  }

  private text(n: Syn | undefined): string {
    return n === undefined ? "" : textOf(this.src, n);
  }

  private uri(name: string): string {
    return `go://${this.path}#${name}`;
  }

  run(root: Syn): void {
    const { out, packages, path } = this;
    // A test file sees its package, but nobody sees the test file.
    const group = packages.packageUri(path);
    const isTest = path.endsWith("_test.go");
    if (isTest && !group.endsWith("#test")) out.edge(out.fileUri, group, "imports", { line: 1 }, 1);
    out.edge(out.fileUri, isTest && !group.endsWith("#test") ? `${group}#internal-test` : group, "member_of", { line: 1 }, 1);
    const top: Where = { owner: out.fileUri };
    for (const n of root.kids) {
      switch (n.type) {
        case "import_declaration":
          for (const spec of (kidOf(n, "import_spec_list") ?? n).kids) {
            const importPath = this.text(kid(spec, "path")).slice(1, -1);
            const directory = packages.directoryFor(path, importPath);
            if (directory !== undefined) out.edge(out.fileUri, `go-pkg://${directory}`, "imports", spec, 0.95);
          }
          break;
        case "type_declaration":
          for (const spec of n.kids) this.type(spec, n);
          break;
        case "function_declaration":
        case "method_declaration":
          this.function(n);
          break;
        case "var_declaration":
        case "const_declaration":
          for (const spec of n.kids.flatMap((k) => (k.type === "var_spec_list" ? k.kids : [k]))) {
            const names = spec.kids.filter((k) => k.field === "name").map((k) => this.text(k)).filter((name) => name !== "_");
            const single = n.kids.length === 1 && n.kids[0]?.type !== "var_spec_list";
            for (const name of names) out.node(this.uri(name), name, "const", single ? n : spec);
            const at: Where = { owner: names[0] === undefined ? out.fileUri : this.uri(names[0]) };
            this.typeUse(kid(spec, "type"), at);
            for (const v of list(kid(spec, "value"))) this.visit(v, at);
          }
          break;
        default:
          this.visit(n, top);
      }
    }
  }

  private type(spec: Syn, declaration: Syn): void {
    const label = kid(spec, "name");
    const type = kid(spec, "type");
    if (label === undefined || type === undefined) return;
    const name = this.text(label);
    const uri = this.uri(name);
    const kind = type.type === "struct_type" ? "struct" : type.type === "interface_type" ? "interface" : "type";
    this.out.node(uri, name, kind, declaration.kids.length === 1 ? declaration : spec);
    const at: Where = { owner: uri, generics: genericsOf(this.src, kid(spec, "type_parameters")) };
    if (type.type === "interface_type") {
      for (const m of type.kids) {
        const key = kid(m, "name");
        if (m.type === "method_elem" && key !== undefined) this.out.node(`${uri}.${this.text(key)}`, this.text(key), "method", m);
      }
    }
    this.typeUse(type, at);
    const decl = this.packages.resolver.entity({ k: "id", name }, { scope: this.path });
    if (decl === undefined || "module" in decl || decl.kind !== "type") return;
    if (spec.type !== "type_alias") {
      for (const base of this.packages.resolver.bases(decl)) this.out.edge(uri, base.uri, "extends", spec, 0.95);
    }
    if (kind === "interface") return;
    for (const contract of this.packages.implementedBy(this.path, decl)) {
      this.out.edge(uri, contract.uri, "implements", spec, 0.8);
      for (const m of contract.members.values()) {
        const own = this.packages.resolver.member(decl, m.name);
        // A call through the interface can land here.
        if (own !== undefined) this.out.edge(m.uri, own.uri, "dispatches", spec, 0.7);
      }
    }
  }

  private function(n: Syn): void {
    const label = kid(n, "name");
    if (label === undefined) return;
    const receiver = n.type === "method_declaration" ? receiverOf(this.src, n) : undefined;
    const name = this.text(label);
    const uri = this.uri(receiver === undefined ? name : `${receiver}.${name}`);
    this.out.node(uri, name, receiver === undefined ? "function" : "method", n);
    let at: Where = { owner: uri, generics: genericsOf(this.src, kid(n, "type_parameters")) };
    for (const p of kid(n, "receiver")?.kids ?? []) {
      // `func (b Box[T])` names the type's parameters again; their bounds are written there.
      for (const k of p.kids) if (k.field === "name") at = this.bind(at, this.text(k), { type: { name: receiver ?? "", args: [] }, env: { scope: this.path } });
    }
    at = this.parameters(n, at);
    const body = kid(n, "body");
    if (body !== undefined) this.visit(body, at);
  }

  private parameters(fn: Syn, at: Where): Where {
    let inside = at;
    for (const group of [kid(fn, "parameters"), kid(fn, "result")]) {
      if (group === undefined) continue;
      if (group.type !== "parameter_list") {
        this.typeUse(group, at);
        continue;
      }
      for (const p of group.kids) {
        const written = kid(p, "type");
        this.typeUse(written, at);
        const one = toRef(this.src, written);
        const type = p.type === "variadic_parameter_declaration" && one !== undefined ? { name: "list", args: [one] } : one;
        for (const k of p.kids) if (k.field === "name") inside = this.bind(inside, this.text(k), { type, env: this.env(at) });
      }
    }
    return inside;
  }

  private bind(at: Where, name: string, local: Local): Where {
    return name === "_" ? at : { ...at, scope: { name, local, outer: at.scope } };
  }

  private env(at: Where): Env {
    return {
      scope: this.path,
      generics: at.generics,
      local: (name) => {
        for (let s = at.scope; s !== undefined; s = s.outer) if (s.name === name) return s.local;
        return undefined;
      },
    };
  }

  /** Names bound by `left := right`, each reading the scope before it. */
  private declare(at: Where, names: Syn[], values: Array<Expr | undefined>): Where {
    const env = this.env(at);
    let next = at;
    names.forEach((n, index) => {
      if (n.type !== "identifier") return;
      const whole = values[0];
      const init = values.length === names.length ? values[index] : whole === undefined ? undefined : ({ k: "item", value: whole, index } as const);
      const name = this.text(n);
      // `a, err := f()` keeps an earlier `err`; its type cannot have changed.
      const known = env.local?.(name);
      if (init === undefined && known !== undefined) return;
      next = this.bind(next, name, { init, env });
    });
    return next;
  }

  /** Walks `n` and returns the scope after it, so declarations reach the statements that follow. */
  private visit(n: Syn, at: Where): Where {
    switch (n.type) {
      case "block":
      case "statement_list":
      case "expression_case":
      case "default_case":
      case "communication_case":
      case "if_statement":
      case "for_statement":
      case "expression_switch_statement":
      case "select_statement": {
        let inside = at;
        for (const k of n.kids) inside = this.visit(k, inside);
        return at;
      }
      case "for_clause": {
        let inside = at;
        for (const k of n.kids) inside = this.visit(k, inside);
        return inside;
      }
      case "range_clause": {
        const right = kid(n, "right");
        if (right !== undefined) this.visit(right, at);
        const value = toExpr(this.src, right);
        const names = list(kid(n, "left"));
        const env = this.env(at);
        const type = this.packages.resolver.typeOf(value, env);
        const element: Expr | undefined = value === undefined ? undefined : { k: "element", value };
        let inside = at;
        names.forEach((k, i) => {
          // A channel gives its value first, everything else its index or key.
          const init = i === 1 || type?.name === "chan" ? element : undefined;
          if (k.type === "identifier") inside = this.bind(inside, this.text(k), { init, env });
        });
        return inside;
      }
      case "short_var_declaration":
      case "receive_statement": {
        const right = list(kid(n, "right"));
        for (const k of right) this.visit(k, at);
        return this.declare(at, list(kid(n, "left")), right.map((k) => toExpr(this.src, k)));
      }
      case "var_declaration":
      case "const_declaration": {
        let inside = at;
        for (const spec of n.kids.flatMap((k) => (k.type === "var_spec_list" ? k.kids : [k]))) {
          const names = spec.kids.filter((k) => k.field === "name");
          const written = kid(spec, "type");
          const values = list(kid(spec, "value"));
          this.typeUse(written, inside);
          for (const v of values) this.visit(v, inside);
          if (written === undefined) inside = this.declare(inside, names, values.map((v) => toExpr(this.src, v)));
          else for (const k of names) inside = this.bind(inside, this.text(k), { type: toRef(this.src, written), env: this.env(inside) });
        }
        return inside;
      }
      case "type_switch_statement": {
        const value = kid(n, "value");
        if (value !== undefined) this.visit(value, at);
        const alias = list(kid(n, "alias"))[0];
        for (const k of n.kids) {
          if (k === value || k.field === "alias") continue;
          const types = k.kids.filter((t) => t.field === "type");
          for (const t of types) this.typeUse(t, at);
          let inside = at;
          if (alias !== undefined) {
            const local: Local = types.length === 1 ? { type: toRef(this.src, types[0]), env: this.env(at) } : { init: toExpr(this.src, value), env: this.env(at) };
            inside = this.bind(at, this.text(alias), local);
          }
          for (const s of k.kids) if (s.field !== "type") inside = this.visit(s, inside);
        }
        return at;
      }
      case "func_literal": {
        const inside = this.parameters(n, at);
        const body = kid(n, "body");
        if (body !== undefined) this.visit(body, inside);
        return at;
      }
      case "call_expression": {
        const fn = kid(n, "function");
        const args = kid(n, "arguments");
        if (fn !== undefined) this.callee(fn, at);
        for (const k of args?.kids ?? []) this.visit(k, at);
        return at;
      }
      case "type_conversion_expression": {
        const type = kid(n, "type");
        if (type?.type === "generic_type") {
          this.link(kid(type, "type") ?? type, at, "calls");
          this.typeUse(kid(type, "type_arguments"), at);
        } else this.typeUse(type, at);
        const operand = kid(n, "operand");
        if (operand !== undefined) this.visit(operand, at);
        return at;
      }
      case "composite_literal":
        this.typeUse(kid(n, "type"), at);
        for (const k of kid(n, "body")?.kids ?? []) this.visit(k, at);
        return at;
      case "keyed_element": {
        // `Name: value`; a key of a map literal may be a constant, a field name never links.
        const value = kid(n, "value");
        if (value !== undefined) this.visit(value, at);
        return at;
      }
      case "type_assertion_expression": {
        this.typeUse(kid(n, "type"), at);
        const operand = kid(n, "operand");
        if (operand !== undefined) this.visit(operand, at);
        return at;
      }
      case "selector_expression": {
        this.link(n, at, "references");
        const operand = kid(n, "operand");
        if (operand !== undefined && operand.type !== "identifier") this.visit(operand, at);
        return at;
      }
      case "identifier":
        this.link(n, at, "references");
        return at;
      case "type_declaration":
      case "labeled_statement":
      case "goto_statement":
      case "break_statement":
      case "continue_statement":
        if (n.type !== "labeled_statement") return at;
        for (const k of n.kids) if (k.type !== "label_name") this.visit(k, at);
        return at;
    }
    if (/_type$/.test(n.type)) this.typeUse(n, at);
    else for (const k of n.kids) this.visit(k, at);
    return at;
  }

  private callee(fn: Syn, at: Where): void {
    let n = fn;
    while (n.type === "parenthesized_expression" && n.kids[0] !== undefined) n = n.kids[0];
    // `New[int](x)` with more than one argument.
    if (n.type === "index_expression" || n.type === "type_instantiation_expression") {
      const inner = n.kids[0];
      const target = inner === undefined ? undefined : this.packages.resolver.entity(toExpr(this.src, inner) ?? { k: "id", name: "" }, this.env(at));
      if (inner !== undefined && target !== undefined && !("module" in target) && target.kind === "function") return this.link(inner, at, "calls");
    }
    if (n.type === "selector_expression") {
      const operand = kid(n, "operand");
      this.link(n, at, "calls");
      if (operand !== undefined && operand.type !== "identifier") this.visit(operand, at);
    } else if (n.type === "identifier") this.link(n, at, "calls");
    else this.visit(n, at);
  }

  private link(n: Syn, at: Where, kind: "calls" | "references"): void {
    const expr = toExpr(this.src, n);
    if (expr === undefined || (expr.k !== "id" && expr.k !== "member")) return;
    const found = this.packages.resolver.entity(expr, this.env(at));
    if (found === undefined || "module" in found || found.uri === at.owner) return;
    if (found.kind === "value" && (kind === "calls" || found.owner !== undefined)) return;
    this.out.edge(at.owner, found.uri, kind, kid(n, "field") ?? kid(n, "name") ?? n, 0.9);
  }

  /** Every type named inside a written type. */
  private typeUse(n: Syn | undefined, at: Where): void {
    if (n === undefined) return;
    if (n.type === "type_identifier" || n.type === "qualified_type") {
      const ref = toRef(this.src, n);
      const type: Decl | undefined = this.packages.resolver.resolve(ref, this.env(at))?.decl;
      if (type !== undefined && type.uri !== at.owner) this.out.edge(at.owner, type.uri, "references", n, 0.9);
      return;
    }
    for (const k of n.kids) this.typeUse(k, at);
  }
}
