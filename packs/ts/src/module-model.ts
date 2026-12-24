import { kid, kidOf, type Syn } from "@kolid/syntax";

/** A written type, reduced to its name and type arguments. */
export interface TypeRef {
  name: string;
  args: TypeRef[];
  /** Set for a function type. */
  fn?: Signature | undefined;
}

export interface Signature {
  params: Array<TypeRef | undefined>;
  returns?: TypeRef | undefined;
}

/** Name of a `TypeRef` whose `args` are the members of a union of several real types. */
export const UNION = "|";
/** Member name of an interface's own call signature. */
export const CALL_SIGNATURE = "()";

/** The part of an expression that decides its type. */
export type Expr =
  | { k: "this" | "super" }
  | { k: "id"; name: string }
  | { k: "member"; object: Expr; name: string }
  | { k: "call" | "new"; callee: Expr }
  | { k: "await" | "element"; value: Expr }
  | { k: "typed"; type: TypeRef }
  /** `import("./x")`, which stands for the module itself. */
  | { k: "module"; specifier: string }
  /** `Promise.all([a, b])`, taken apart by position. */
  | { k: "tuple"; items: Array<Expr | undefined> };

export interface Member {
  name: string;
  callable: boolean;
  params?: Array<TypeRef | undefined> | undefined;
  /** Return type when callable, value type otherwise. */
  type?: TypeRef | undefined;
  init?: Expr | undefined;
  node: Syn;
}

export interface Decl {
  name: string;
  kind: "function" | "class" | "interface" | "type_alias" | "enum" | "const";
  node: Syn;
  members: Map<string, Member>;
  bases: TypeRef[];
  implemented: TypeRef[];
  params?: Array<TypeRef | undefined> | undefined;
  /** Return type of a function, declared type of a const, target of an alias. */
  type?: TypeRef | undefined;
  init?: Expr | undefined;
}

export interface ImportBinding {
  specifier: string;
  /** Exported name, `default`, or `*` for a namespace import. */
  imported: string;
}

export interface ReexportEntry {
  specifier: string;
  /** Exported name in the target module, or `*`. */
  imported: string;
  /** Name this module exports it under; undefined for a bare `export *`. */
  exported?: string | undefined;
  line: number;
}

export interface ModuleModel {
  decls: Map<string, Decl>;
  imports: Map<string, ImportBinding>;
  /** Every module this one loads, with the statement's line. */
  importedModules: Array<{ specifier: string; line: number; typeOnly?: boolean | undefined }>;
  reexports: ReexportEntry[];
  /** Exported name to local name, for exports declared here. */
  exports: Map<string, string>;
}

export const textOf = (src: string, n: Syn): string => src.slice(n.start, n.end);

const FUNCTION_VALUES = new Set(["arrow_function", "function_expression", "generator_function"]);
export const isFunctionValue = (n: Syn | undefined): boolean => n !== undefined && FUNCTION_VALUES.has(n.type);

/** Drops wrappers that do not change which value an expression is. */
export function unwrap(n: Syn): Syn {
  let cur = n;
  while (
    ["parenthesized_expression", "non_null_expression", "satisfies_expression"].includes(cur.type) &&
    cur.kids[0] !== undefined
  ) {
    cur = cur.kids[0];
  }
  return cur;
}

export function toTypeRef(src: string, n: Syn | undefined): TypeRef | undefined {
  if (n === undefined) return undefined;
  switch (n.type) {
    case "type_annotation":
    case "parenthesized_type":
    case "readonly_type":
      return toTypeRef(src, n.kids[0]);
    case "type_identifier":
    case "identifier":
    case "this_type":
      return { name: textOf(src, n), args: [] };
    case "nested_type_identifier":
      return { name: textOf(src, n).replace(/\s+/g, ""), args: [] };
    case "generic_type": {
      const base = toTypeRef(src, kid(n, "name"));
      const args = kidOf(n, "type_arguments")?.kids.map((a) => toTypeRef(src, a) ?? { name: "", args: [] }) ?? [];
      return base === undefined ? undefined : { name: base.name, args };
    }
    case "array_type": {
      const element = toTypeRef(src, n.kids[0]);
      return element === undefined ? undefined : { name: "Array", args: [element] };
    }
    case "union_type": {
      // `X | undefined` still names X; a union of two real types names neither.
      const parts = n.kids.flatMap((k): Syn[] => (k.type === "union_type" ? k.kids : [k]));
      const real = parts.filter((k) => !/^(undefined|null)$/.test(textOf(src, k)));
      if (real.length === 1) return toTypeRef(src, real[0]);
      return { name: UNION, args: real.flatMap((k) => toTypeRef(src, k) ?? []) };
    }
    case "function_type":
      return { name: "", args: [], fn: { params: paramTypes(src, n), returns: toTypeRef(src, kid(n, "return_type")) } };
    default:
      return undefined;
  }
}

export function paramTypes(src: string, fn: Syn): Array<TypeRef | undefined> {
  return (kid(fn, "parameters")?.kids ?? [])
    .filter((p) => !/^this\b/.test(textOf(src, p)))
    .map((p) => toTypeRef(src, kid(p, "type")));
}

export function toExpr(src: string, node: Syn | undefined): Expr | undefined {
  if (node === undefined) return undefined;
  const n = unwrap(node);
  switch (n.type) {
    case "this":
      return { k: "this" };
    case "super":
      return { k: "super" };
    case "identifier":
      return { k: "id", name: textOf(src, n) };
    case "member_expression": {
      const object = toExpr(src, kid(n, "object"));
      const name = kid(n, "property");
      return object === undefined || name === undefined ? undefined : { k: "member", object, name: textOf(src, name) };
    }
    case "call_expression": {
      const fn = kid(n, "function");
      const first = kid(n, "arguments")?.kids[0];
      if (fn?.type === "import") return first?.type === "string" ? { k: "module", specifier: textOf(src, first).slice(1, -1) } : undefined;
      if (first?.type === "array" && fn !== undefined && textOf(src, fn) === "Promise.all") return { k: "tuple", items: first.kids.map((k) => toExpr(src, k)) };
      const callee = toExpr(src, fn);
      return callee === undefined ? undefined : { k: "call", callee };
    }
    case "new_expression": {
      const callee = toExpr(src, kid(n, "constructor"));
      return callee === undefined ? undefined : { k: "new", callee };
    }
    case "subscript_expression": {
      const value = toExpr(src, kid(n, "object"));
      return value === undefined ? undefined : { k: "element", value };
    }
    case "await_expression": {
      const value = toExpr(src, n.kids[0]);
      return value === undefined ? undefined : { k: "await", value };
    }
    case "as_expression": {
      const type = toTypeRef(src, n.kids[1]);
      return type === undefined ? toExpr(src, n.kids[0]) : { k: "typed", type };
    }
    case "assignment_expression":
      return toExpr(src, kid(n, "right"));
    case "binary_expression": {
      // `a ?? b` and `a || b`: the left side names the type often enough, and only if it resolves.
      const op = src.slice(n.kids[0]?.end ?? 0, n.kids[1]?.start ?? 0).trim();
      return op === "??" || op === "||" ? toExpr(src, n.kids[0]) : undefined;
    }
    default:
      return undefined;
  }
}

/**
 * The returned expression when a function has exactly one `return` of its own. Locals are
 * replaced by what they were initialised with, so the result only names module-level symbols.
 */
function soleReturn(src: string, fn: Syn): Expr | undefined {
  const body = kid(fn, "body");
  if (body === undefined) return undefined;
  const locals = new Map<string, Expr | undefined>();
  for (const p of kid(fn, "parameters")?.kids ?? []) {
    const type = toTypeRef(src, kid(p, "type"));
    for (const name of patternNames(src, kid(p, "pattern") ?? p)) {
      locals.set(name, kid(p, "pattern")?.type === "identifier" && type !== undefined ? { k: "typed", type } : undefined);
    }
  }
  const single = kid(fn, "parameter");
  if (single !== undefined) locals.set(textOf(src, single), undefined);

  const returns: Syn[] = [];
  const visit = (n: Syn): void => {
    if (n.type === "return_statement") returns.push(n);
    if (n.type === "variable_declarator") {
      const name = kid(n, "name");
      const type = toTypeRef(src, kid(n, "type"));
      if (name?.type === "identifier") {
        locals.set(textOf(src, name), type !== undefined ? { k: "typed", type } : toExpr(src, kid(n, "value")));
      } else if (name !== undefined) for (const id of patternNames(src, name)) locals.set(id, undefined);
    }
    if (!isFunctionValue(n) && !/^(function_declaration|class|class_declaration|method_definition)$/.test(n.type)) {
      n.kids.forEach(visit);
    }
  };
  if (body.type === "statement_block") visit(body);
  const value = body.type === "statement_block" ? (returns.length === 1 ? returns[0]?.kids[0] : undefined) : body;
  return inline(toExpr(src, value), locals, 6);
}

function inline(e: Expr | undefined, locals: ReadonlyMap<string, Expr | undefined>, fuel: number): Expr | undefined {
  if (e === undefined || fuel === 0) return undefined;
  switch (e.k) {
    case "id":
      return locals.has(e.name) ? inline(locals.get(e.name), locals, fuel - 1) : e;
    case "member": {
      const object = inline(e.object, locals, fuel);
      return object === undefined ? undefined : { ...e, object };
    }
    case "call":
    case "new": {
      const callee = inline(e.callee, locals, fuel);
      return callee === undefined ? undefined : { ...e, callee };
    }
    case "await":
    case "element": {
      const value = inline(e.value, locals, fuel);
      return value === undefined ? undefined : { ...e, value };
    }
    default:
      return e;
  }
}

/** Every name a binding pattern introduces. */
export function patternNames(src: string, n: Syn): string[] {
  if (n.type === "identifier" || n.type === "shorthand_property_identifier_pattern") return [textOf(src, n)];
  if (n.type === "pair_pattern") return n.kids.slice(1).flatMap((k) => patternNames(src, k));
  if (n.type === "assignment_pattern" || n.type === "object_assignment_pattern") {
    return n.kids.slice(0, 1).flatMap((k) => patternNames(src, k));
  }
  return /pattern$/.test(n.type) ? n.kids.flatMap((k) => patternNames(src, k)) : [];
}

function callable(src: string, name: string, fn: Syn, node: Syn): Member {
  const type = toTypeRef(src, kid(fn, "return_type"));
  // An untyped `async` function yields its unwrapped value; `await` passes that through.
  return { name, callable: true, type, params: paramTypes(src, fn), init: type === undefined ? soleReturn(src, fn) : undefined, node };
}

function memberName(src: string, n: Syn | undefined): string | undefined {
  if (n === undefined) return undefined;
  if (n.type === "string") return textOf(src, n).slice(1, -1);
  return /^(property_identifier|private_property_identifier|identifier|number)$/.test(n.type) ? textOf(src, n) : undefined;
}

function readMembers(src: string, body: Syn | undefined): Map<string, Member> {
  const members = new Map<string, Member>();
  const add = (m: Member): void => {
    // An implementation replaces its overload signatures.
    const prev = members.get(m.name);
    if (prev === undefined || /signature$/.test(prev.node.type)) {
      members.set(m.name, { ...m, type: m.type ?? prev?.type });
    }
  };
  for (const n of body?.kids ?? []) {
    if (n.type === "call_signature") add(callable(src, CALL_SIGNATURE, n, n));
    const name = memberName(src, kid(n, "name") ?? kid(n, "key"));
    if (name === undefined) continue;
    if (n.type === "method_definition" || n.type === "method_signature" || n.type === "abstract_method_signature") {
      const head = src.slice(n.start, kid(n, "name")?.start ?? n.start);
      if (/\b(get|set)\s*$/.test(head)) {
        if (/\bget\s*$/.test(head)) add({ ...callable(src, name, n, n), callable: false });
        else if (!members.has(name)) add({ name, callable: false, node: n });
      } else {
        add(callable(src, name, n, n));
      }
      if (name === "constructor") {
        // `constructor(private api: Api)` declares a property.
        for (const p of kid(n, "parameters")?.kids ?? []) {
          const pattern = kid(p, "pattern");
          if (pattern?.type !== "identifier" || !/^\s*(public|private|protected|readonly|override)\b/.test(textOf(src, p))) continue;
          add({ name: textOf(src, pattern), callable: false, type: toTypeRef(src, kid(p, "type")), init: toExpr(src, kid(p, "value")), node: p });
        }
      }
    } else if (/^(public_field_definition|property_signature|pair)$/.test(n.type)) {
      const value = kid(n, "value");
      const type = kid(n, "type");
      if (value !== undefined && isFunctionValue(value)) add(callable(src, name, value, n));
      else if (type?.kids[0]?.type === "function_type") {
        add(callable(src, name, type.kids[0], n));
      } else add({ name, callable: false, type: toTypeRef(src, type), init: toExpr(src, value), node: n });
    }
  }
  return members;
}

function declare(src: string, model: ModuleModel, n: Syn): string[] {
  const nameNode = kid(n, "name");
  const name = nameNode === undefined ? undefined : textOf(src, nameNode);
  const empty = { members: new Map<string, Member>(), bases: [], implemented: [] };
  const put = (d: Decl): string[] => {
    const prev = model.decls.get(d.name);
    // Overload signatures give way to the implementation but keep their written return type.
    if (prev === undefined || prev.node.type === "function_signature") {
      model.decls.set(d.name, { ...d, type: d.type ?? prev?.type });
    } else if (prev.kind === "interface" || d.kind === "interface") {
      // Declaration merging: a value or class wins, and both sets of members count.
      const main = prev.kind === "interface" ? d : prev;
      const other = main === d ? prev : d;
      model.decls.set(d.name, {
        ...main,
        members: new Map([...other.members, ...main.members]),
        bases: [...main.bases, ...other.bases],
      });
    }
    return [d.name];
  };

  switch (n.type) {
    case "function_declaration":
    case "generator_function_declaration":
    case "function_signature": {
      if (name === undefined) return [];
      const fn = callable(src, name, n, n);
      return put({ name, kind: "function", node: n, ...empty, params: fn.params, type: fn.type, init: fn.init });
    }
    case "class_declaration":
    case "abstract_class_declaration":
    case "class": {
      if (name === undefined) return [];
      return put(readClass(src, n, name));
    }
    case "interface_declaration": {
      if (name === undefined) return [];
      const bases = (kidOf(n, "extends_type_clause")?.kids ?? []).flatMap((t) => toTypeRef(src, t) ?? []);
      return put({ name, kind: "interface", node: n, members: readMembers(src, kid(n, "body")), bases, implemented: [] });
    }
    case "type_alias_declaration": {
      if (name === undefined) return [];
      const value = kid(n, "value");
      const parts = value?.type === "intersection_type" ? value.kids : value === undefined ? [] : [value];
      const members = new Map(parts.filter((p) => p.type === "object_type").flatMap((p) => [...readMembers(src, p)]));
      const refs = parts.flatMap((p) => (p.type === "object_type" ? [] : (toTypeRef(src, p) ?? [])));
      return put({ name, kind: "type_alias", node: n, members, bases: refs, implemented: [] });
    }
    case "enum_declaration":
      return name === undefined ? [] : put({ name, kind: "enum", node: n, ...empty });
    case "lexical_declaration":
    case "variable_declaration":
      return n.kids.flatMap((d) => {
        const id = kid(d, "name");
        if (d.type !== "variable_declarator" || id?.type !== "identifier") return [];
        const raw = kid(d, "value");
        const value = raw === undefined ? undefined : unwrap(raw);
        const text = textOf(src, id);
        if (value !== undefined && isFunctionValue(value)) {
          const fn = callable(src, text, value, d);
          return put({ name: text, kind: "function", node: d, ...empty, params: fn.params, type: fn.type, init: fn.init });
        }
        if (value?.type === "class") {
          return put(readClass(src, value, text));
        }
        const members = value?.type === "object" ? readMembers(src, value) : new Map<string, Member>();
        return put({ name: text, kind: "const", node: d, ...empty, members, type: toTypeRef(src, kid(d, "type")), init: toExpr(src, value) });
      });
    default:
      return [];
  }
}

function readClass(src: string, node: Syn, name: string): Decl {
  const heritage = kidOf(node, "class_heritage");
  const ext = heritage === undefined ? undefined : kidOf(heritage, "extends_clause");
  const base = ext === undefined ? undefined : kid(ext, "value");
  const impl = heritage === undefined ? undefined : kidOf(heritage, "implements_clause");
  return {
    name,
    kind: "class",
    node,
    members: readMembers(src, kid(node, "body")),
    bases: base !== undefined && /^(identifier|member_expression)$/.test(base.type) ? [{ name: textOf(src, base), args: [] }] : [],
    implemented: (impl?.kids ?? []).flatMap((t) => toTypeRef(src, t) ?? []),
  };
}

function emptyModel(): ModuleModel {
  return { decls: new Map(), imports: new Map(), importedModules: [], reexports: [], exports: new Map() };
}

export function readModule(src: string, root: Syn): ModuleModel {
  const model = emptyModel();
  const str = (n: Syn | undefined): string | undefined => (n === undefined ? undefined : textOf(src, n).slice(1, -1));

  for (const n of root.kids) {
    if (n.type === "import_statement") {
      const specifier = str(kid(n, "source") ?? kidOf(n, "import_require_clause")?.kids.find((k) => k.type === "string"));
      if (specifier === undefined) continue;
      const typeOnly = isTypeOnly(src, n, kidOf(kidOf(n, "import_clause") ?? n, "named_imports"), kidOf(n, "import_clause")?.kids.length ?? 0);
      model.importedModules.push({ specifier, line: n.line, typeOnly });
      const req = kidOf(n, "import_require_clause")?.kids[0];
      if (req !== undefined) model.imports.set(textOf(src, req), { specifier, imported: "*" });
      for (const c of kidOf(n, "import_clause")?.kids ?? []) {
        if (c.type === "identifier") model.imports.set(textOf(src, c), { specifier, imported: "default" });
        else if (c.type === "namespace_import" && c.kids[0] !== undefined) {
          model.imports.set(textOf(src, c.kids[0]), { specifier, imported: "*" });
        } else if (c.type === "named_imports") {
          for (const s of c.kids) {
            const name = kid(s, "name");
            if (name === undefined) continue;
            model.imports.set(textOf(src, kid(s, "alias") ?? name), { specifier, imported: textOf(src, name) });
          }
        }
      }
    } else if (n.type === "export_statement") {
      readExport(src, model, n);
    } else {
      // `const x = require("./x")` in CommonJS files.
      declare(src, model, n.type === "ambient_declaration" ? (n.kids[0] ?? n) : n);
      for (const d of /^(lexical|variable)_declaration$/.test(n.type) ? n.kids : []) readRequire(src, model, d);
    }
  }
  // `import { a } from "./a"; export { a };` is a re-export written in two statements.
  for (const [exported, local] of model.exports) {
    const imp = model.decls.has(local) ? undefined : model.imports.get(local);
    if (imp === undefined) continue;
    model.exports.delete(exported);
    model.reexports.push({ specifier: imp.specifier, imported: imp.imported, exported, line: 1 });
  }
  return model;
}

/** `import type { A }`, `export type { A } from`, or `import { type A, type B }`. */
function isTypeOnly(src: string, statement: Syn, names: Syn | undefined, clauseParts: number): boolean {
  if (/^(import|export)\s+type\s*[\w$*{]/.test(src.slice(statement.start, statement.end)) && !/^import\s+type\s+from\b/.test(src.slice(statement.start, statement.end))) return true;
  return clauseParts === 1 && names !== undefined && names.kids.length > 0 && names.kids.every((s) => /^type\s/.test(textOf(src, s)));
}

function readRequire(src: string, model: ModuleModel, d: Syn): void {
  const value = kid(d, "value");
  const name = kid(d, "name");
  if (value?.type !== "call_expression" || name === undefined) return;
  const fn = kid(value, "function");
  const arg = kid(value, "arguments")?.kids[0];
  if (fn === undefined || textOf(src, fn) !== "require" || arg?.type !== "string") return;
  const specifier = textOf(src, arg).slice(1, -1);
  model.importedModules.push({ specifier, line: d.line });
  if (name.type === "identifier") {
    model.decls.delete(textOf(src, name));
    model.imports.set(textOf(src, name), { specifier, imported: "*" });
  } else if (name.type === "object_pattern") {
    for (const p of name.kids) {
      if (p.type === "shorthand_property_identifier_pattern") {
        model.imports.set(textOf(src, p), { specifier, imported: textOf(src, p) });
      }
    }
  }
}

function readExport(src: string, model: ModuleModel, n: Syn): void {
  const source = kid(n, "source");
  const clause = kidOf(n, "export_clause");
  if (source !== undefined) {
    const specifier = textOf(src, source).slice(1, -1);
    model.importedModules.push({ specifier, line: n.line, typeOnly: isTypeOnly(src, n, clause, 1) });
    const ns = kidOf(n, "namespace_export");
    if (clause !== undefined) {
      for (const s of clause.kids) {
        const name = kid(s, "name");
        if (name === undefined) continue;
        model.reexports.push({ specifier, imported: textOf(src, name), exported: textOf(src, kid(s, "alias") ?? name), line: n.line });
      }
    } else {
      const alias = ns?.kids[0];
      model.reexports.push({ specifier, imported: "*", exported: alias === undefined ? undefined : textOf(src, alias), line: n.line });
    }
    return;
  }
  for (const s of clause?.kids ?? []) {
    const name = kid(s, "name");
    if (name !== undefined) model.exports.set(textOf(src, kid(s, "alias") ?? name), textOf(src, name));
  }
  const isDefault = /^export\s+default\b/.test(src.slice(n.start, n.start + 40));
  const decl = kid(n, "declaration");
  for (const name of decl === undefined ? [] : declare(src, model, decl)) {
    model.exports.set(isDefault ? "default" : name, name);
  }
  const value = kid(n, "value");
  if (isDefault && value !== undefined) {
    if (value.type === "identifier") model.exports.set("default", textOf(src, value));
    else {
      const cls = value.type === "class" ? readClass(src, value, "default") : undefined;
      const fn = isFunctionValue(value) ? callable(src, "default", value, n) : undefined;
      model.decls.set("default", cls ?? {
        name: "default",
        kind: fn === undefined ? "const" : "function",
        node: n,
        members: value.type === "object" ? readMembers(src, value) : new Map(),
        bases: [],
        implemented: [],
        params: fn?.params,
        type: fn?.type,
        init: fn === undefined ? toExpr(src, value) : fn.init,
      });
      model.exports.set("default", "default");
    }
  }
}
