import { kid, kidOf, type Decl, type Env, type Expr, type Ref, type Syn } from "@kolid/syntax";
import { bindLocals, bodyScope } from "./scope.js";

export interface ImportBinding {
  /** Dots of a relative import; 0 for an absolute one. */
  level: number;
  module: string;
  /** Imported name; undefined when the name stands for the module itself. */
  name?: string | undefined;
}

export interface PyModule {
  file: string;
  decls: Map<string, Decl>;
  imports: Map<string, ImportBinding>;
  /** Modules this one star-imports. */
  stars: ImportBinding[];
  /** Every import with its line, for file links. */
  statements: Array<ImportBinding & { line: number }>;
  /** Declaration of each class and function node that has a symbol. */
  symbols: Map<Syn, Decl>;
  src: string;
  root: Syn;
}

export const textOf = (src: string, n: Syn): string => src.slice(n.start, n.end);

/** Names whose argument is what the value is used as. */
const TRANSPARENT = /^(?:Optional|Annotated|Final|ClassVar|Awaitable|Required|NotRequired|ReadOnly|Mapped)$/;

export function toRef(src: string, n: Syn | undefined): Ref | undefined {
  if (n === undefined) return undefined;
  switch (n.type) {
    case "type":
    case "parenthesized_expression":
      return toRef(src, n.kids[0]);
    case "identifier":
    case "attribute":
      return { name: textOf(src, n).replace(/\s+/g, ""), args: [] };
    case "string": {
      // A quoted annotation. Anything beyond a dotted name is left alone.
      const text = textOf(src, n).replace(/^\w*["']+|["']+$/g, "").replace(/\s*\|\s*None$/, "");
      const inner = /^(?:\w+\.)*Optional\[(.*)\]$/.exec(text)?.[1] ?? text;
      return /^[\w.]+$/.test(inner) ? { name: inner, args: [] } : undefined;
    }
    case "generic_type":
    case "subscript": {
      const head = n.kids[0];
      if (head === undefined) return undefined;
      const name = textOf(src, head).replace(/\s+/g, "");
      const args = (n.type === "subscript" ? n.kids.slice(1) : kidOf(n, "type_parameter")?.kids ?? []).map((a) => toRef(src, a));
      const short = name.slice(name.lastIndexOf(".") + 1);
      if (TRANSPARENT.test(short)) return args[0];
      if (short === "Union") {
        const real = args.filter((a) => a !== undefined && a.name !== "None");
        return real.length === 1 ? real[0] : undefined;
      }
      if (short === "Coroutine") return args[2];
      if (short === "Callable") return { name: "fn", args: args[1] === undefined ? [] : [args[1]] };
      if (short === "tuple" || short === "Tuple") {
        const every = n.kids.length > 0 && textOf(src, n).includes("...");
        return { name: every ? "list" : "()", args: args.map((a) => a ?? { name: "", args: [] }) };
      }
      return { name, args: args.map((a) => a ?? { name: "", args: [] }) };
    }
    case "union_type":
    case "binary_operator": {
      const real = flattenUnion(n).filter((k) => textOf(src, k) !== "None");
      return real.length === 1 ? toRef(src, real[0]) : undefined;
    }
    default:
      return undefined;
  }
}

function flattenUnion(n: Syn): Syn[] {
  const inner = n.type === "type" && n.kids.length === 1 ? (n.kids[0] as Syn) : n;
  return inner.type === "union_type" || inner.type === "binary_operator" ? inner.kids.flatMap(flattenUnion) : [inner];
}

export function toExpr(src: string, n: Syn | undefined): Expr | undefined {
  if (n === undefined) return undefined;
  switch (n.type) {
    case "identifier":
      return { k: "id", name: textOf(src, n) };
    case "attribute": {
      const object = toExpr(src, kid(n, "object"));
      const name = kid(n, "attribute");
      return object === undefined || name === undefined ? undefined : { k: "member", object, name: textOf(src, name) };
    }
    case "call": {
      const fn = kid(n, "function");
      const args = kid(n, "arguments");
      // `super().x` and `super(A, self).x`
      if (fn?.type === "identifier" && textOf(src, fn) === "super") return { k: "id", name: "super()" };
      if (fn !== undefined && /^(?:typing\.)?cast$/.test(textOf(src, fn))) {
        const type = toRef(src, args?.kids[0]);
        return type === undefined ? undefined : { k: "typed", type };
      }
      // `list(x)` holds what `x` holds.
      if (fn?.type === "identifier" && args?.kids.length === 1 && /^(?:list|tuple|set|sorted|reversed|iter)$/.test(textOf(src, fn))) return toExpr(src, args.kids[0]);
      const callee = toExpr(src, fn);
      return callee === undefined ? undefined : { k: "call", callee };
    }
    case "subscript": {
      const value = toExpr(src, kid(n, "value"));
      const index = kid(n, "subscript");
      if (value === undefined) return undefined;
      if (index?.type === "slice") return value;
      return index?.type === "integer" ? { k: "item", value: { k: "element", value }, index: 0 } : { k: "element", value };
    }
    case "await":
    case "parenthesized_expression":
      return toExpr(src, n.kids[0]);
    case "named_expression":
      return toExpr(src, kid(n, "value"));
    case "boolean_operator":
      // `a or b`
      return toExpr(src, kid(n, "left"));
    case "conditional_expression":
      return toExpr(src, n.kids[0]);
    case "string":
    case "concatenated_string":
      return { k: "typed", type: { name: "str", args: [] } };
    case "list":
    case "list_comprehension":
    case "set":
    case "generator_expression":
      return undefined;
    default:
      return undefined;
  }
}

const decorators = (src: string, definition: Syn, parent: Syn | undefined): string[] =>
  parent?.type === "decorated_definition"
    ? parent.kids.filter((k) => k.type === "decorator").map((k) => textOf(src, k).replace(/^@\s*/, "").replace(/\(.*$/s, ""))
    : [];

/** Statements of a block, with those under `if`, `try` and `with` at the same level. */
export function* statements(block: Syn): Generator<Syn> {
  for (const n of block.kids) {
    if (/^(?:if|try|with|while|for)_statement$|^(?:else|elif|except|except_group|finally)_clause$|^block$/.test(n.type)) yield* statements(n);
    else yield n;
  }
}

export function readModule(file: string, src: string, root: Syn): PyModule {
  const module: PyModule = { file, decls: new Map(), imports: new Map(), stars: [], statements: [], symbols: new Map(), src, root };
  const env: Env = { scope: file };

  const functionDecl = (n: Syn, name: string, uri: string, owner: Decl | undefined, marks: string[]): Decl => {
    const written = toRef(src, kid(n, "return_type"));
    const context = marks.some((m) => /(?:^|\.)(?:async)?contextmanager$/.test(m));
    const decl: Decl = {
      name, uri, owner, scope: file, members: new Map(), bases: [],
      kind: owner !== undefined && marks.some((m) => /^(?:\w+\.)*(?:cached_)?property$|\.setter$|\.getter$/.test(m)) ? "value" : "function",
      type: context && written !== undefined ? { name: "ContextManager", args: written.args } : written,
    };
    if (written === undefined && !context) decl.value = lazy(() => soleReturn(module, n, decl, marks));
    return decl;
  };

  const classDecl = (n: Syn, name: string, uri: string): Decl => {
    const decl: Decl = {
      name, uri, kind: "type", scope: file, members: new Map(),
      bases: (kid(n, "superclasses")?.kids ?? []).filter((k) => k.type !== "keyword_argument").flatMap((k) => toRef(src, k) ?? []),
    };
    const value = (attribute: string, at: Partial<Decl>): void => {
      const known = decl.members.get(attribute);
      if (known === undefined) decl.members.set(attribute, { name: attribute, uri: `${uri}.${attribute}`, owner: decl, kind: "value", scope: file, members: new Map(), bases: [], ...at });
      else if (known.kind === "value" && known.type === undefined && at.type !== undefined) known.type = at.type;
      else if (known.kind === "value" && known.type === undefined && known.value === undefined) known.value = at.value;
    };
    const methods: Array<{ n: Syn; marks: string[] }> = [];
    for (const raw of statements(kid(n, "body") ?? n)) {
      const inner = raw.type === "decorated_definition" ? kid(raw, "definition") ?? raw : raw;
      const label = kid(inner, "name");
      if (inner.type === "function_definition" && label !== undefined) {
        const key = textOf(src, label);
        const marks = decorators(src, inner, raw);
        const member = functionDecl(inner, key, `${uri}.${key}`, decl, marks);
        // A property's setter shares its name; the getter knows the type.
        if (!decl.members.has(key) || !marks.some((m) => /\.(?:setter|deleter)$|(?:^|\.)overload$/.test(m))) {
          const before = decl.members.get(key);
          if (before === undefined || before.kind === "value" || member.type !== undefined || before.type === undefined) decl.members.set(key, member);
        }
        module.symbols.set(inner, decl.members.get(key) ?? member);
        methods.push({ n: inner, marks });
      } else if (inner.type === "class_definition" && label !== undefined) {
        const key = textOf(src, label);
        const nested = classDecl(inner, key, `${uri}.${key}`);
        decl.members.set(key, nested);
      } else {
        const assignment = inner.type === "expression_statement" ? kidOf(inner, "assignment") : undefined;
        const left = assignment === undefined ? undefined : kid(assignment, "left");
        if (assignment === undefined || left?.type !== "identifier") continue;
        const init = toExpr(src, kid(assignment, "right"));
        value(textOf(src, left), {
          type: toRef(src, kid(assignment, "type")),
          value: init === undefined ? undefined : () => ({ expr: init, env: { ...env, self: decl } }),
        });
      }
    }
    // Attributes a method gives to `self`.
    for (const { n: method } of methods) {
      const self = kid(method, "parameters")?.kids[0];
      if (self === undefined) continue;
      const selfName = textOf(src, self);
      const visit = (s: Syn): void => {
        if (s.type === "class_definition") return;
        const left = s.type === "assignment" ? kid(s, "left") : undefined;
        if (left?.type === "attribute" && textOf(src, kid(left, "object") as Syn) === selfName) {
          const init = toExpr(src, kid(s, "right"));
          value(textOf(src, kid(left, "attribute") as Syn), {
            type: toRef(src, kid(s, "type")),
            value: init === undefined ? undefined : lazy(() => ({ expr: init, env: bodyScope(module, method, { ...env, self: decl }, []) })),
          });
        }
        s.kids.forEach(visit);
      };
      visit(kid(method, "body") ?? method);
    }
    module.symbols.set(n, decl);
    return decl;
  };

  for (const raw of statements(root)) {
    const n = raw.type === "decorated_definition" ? kid(raw, "definition") ?? raw : raw;
    const label = kid(n, "name");
    if (n.type === "class_definition" && label !== undefined) {
      const name = textOf(src, label);
      if (!module.decls.has(name)) module.decls.set(name, classDecl(n, name, `py://${file}#${name}`));
    } else if (n.type === "function_definition" && label !== undefined) {
      const name = textOf(src, label);
      const marks = decorators(src, n, raw);
      const decl = functionDecl(n, name, `py://${file}#${name}`, undefined, marks);
      const known = module.decls.get(name);
      if (known === undefined || (known.kind === "function" && known.type === undefined)) module.decls.set(name, decl);
      module.symbols.set(n, module.decls.get(name) ?? decl);
    } else if (n.type === "expression_statement") {
      const assignment = kidOf(n, "assignment");
      const left = assignment === undefined ? undefined : kid(assignment, "left");
      if (assignment === undefined || left?.type !== "identifier") continue;
      const name = textOf(src, left);
      const right = kid(assignment, "right");
      const init = toExpr(src, right);
      if (module.decls.has(name)) continue;
      const alias = right?.type === "identifier" || right?.type === "attribute" ? toRef(src, right) : undefined;
      module.decls.set(name, {
        name, uri: `py://${file}#${name}`, scope: file, members: new Map(), bases: [],
        kind: "value", type: toRef(src, kid(assignment, "type")),
        value: init === undefined ? undefined : () => ({ expr: init, env }),
      });
      // `Handler = other.Handler`
      if (alias !== undefined && alias.name !== name && kid(assignment, "type") === undefined) aliases.set(module.decls.get(name) as Decl, alias);
    }
  }

  const visitImports = (n: Syn, top: boolean): void => {
    if (n.type === "import_statement" || n.type === "import_from_statement") readImport(module, n, top);
    else for (const k of n.kids) visitImports(k, top && !/^(?:function|class)_definition$/.test(k.type));
  };
  visitImports(root, true);
  return module;
}

/** Module-level names assigned from another name; followed when that name is a class or function. */
export const aliases = new WeakMap<Decl, Ref>();

function readImport(module: PyModule, n: Syn, top: boolean): void {
  const { src } = module;
  const bind = (name: string, to: ImportBinding): void => {
    if (top || !module.imports.has(name)) module.imports.set(name, to);
  };
  const from = kid(n, "module_name");
  const text = from === undefined ? "" : textOf(src, from).replace(/\s+/g, "");
  const level = /^\.*/.exec(text)?.[0].length ?? 0;
  const source = text.slice(level);
  if (n.type === "import_from_statement") module.statements.push({ level, module: source, line: n.line });
  if (kidOf(n, "wildcard_import") !== undefined) {
    module.stars.push({ level, module: source });
    return;
  }
  for (const item of n.kids) {
    if (item.field !== "name") continue;
    const path = textOf(src, item.type === "aliased_import" ? (kid(item, "name") as Syn) : item).replace(/\s+/g, "");
    const alias = item.type === "aliased_import" ? textOf(src, kid(item, "alias") as Syn) : undefined;
    if (n.type === "import_from_statement") {
      bind(alias ?? path, { level, module: source, name: path });
      module.statements.push({ level, module: source, name: path, line: item.line });
    } else {
      // `import a.b` binds `a`; `import a.b as c` binds the submodule.
      bind(alias ?? (path.split(".")[0] as string), { level: 0, module: alias === undefined ? (path.split(".")[0] as string) : path });
      module.statements.push({ level: 0, module: path, line: item.line });
    }
  }
}

function lazy<T>(make: () => T): () => T {
  let made: { value: T } | undefined;
  return () => (made ??= { value: make() }).value;
}

/** What a function without a written type returns, when all its `return`s name one thing. */
function soleReturn(module: PyModule, fn: Syn, decl: Decl, marks: string[]): { expr: Expr; env: Env } | undefined {
  const found: Syn[] = [];
  let yields = false;
  const visit = (n: Syn): void => {
    if (/^(?:function|class)_definition$|^lambda$/.test(n.type)) return;
    if (n.type === "yield") yields = true;
    if (n.type === "return_statement" && n.kids[0] !== undefined && n.kids[0].type !== "none") found.push(n.kids[0]);
    n.kids.forEach(visit);
  };
  visit(kid(fn, "body") ?? fn);
  if (found.length !== 1 || yields) return undefined;
  const expr = toExpr(module.src, found[0]);
  return expr === undefined ? undefined : { expr, env: bodyScope(module, fn, { scope: module.file, self: decl.owner }, marks) };
}

export { bindLocals, bodyScope, decorators };
