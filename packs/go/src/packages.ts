import type { RepoFiles } from "@kolid/kernel/graph-types";
import { kid, kidOf, NominalResolver, parseSource, type Decl, type Entity, type Expr, type Ref, type Syn } from "@kolid/syntax";

export interface GoFile {
  path: string;
  package: string;
  /** Local name, or the import path itself for `.` and unnamed imports, to the import path. */
  imports: Array<{ name?: string | undefined; path: string; line: number }>;
  decls: Decl[];
  /** Methods written here, by receiver type. */
  methods: Array<{ receiver: string; decl: Decl }>;
}

interface GoPackage {
  directory: string;
  name: string;
  files: GoFile[];
  decls: Map<string, Decl>;
}

export const textOf = (src: string, n: Syn): string => src.slice(n.start, n.end);
const directoryOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const listed = (n: Syn | undefined): Syn[] => (n === undefined ? [] : n.type === "expression_list" ? n.kids : [n]);

export function toRef(src: string, n: Syn | undefined): Ref | undefined {
  if (n === undefined) return undefined;
  switch (n.type) {
    case "type_identifier":
    case "identifier":
      return { name: textOf(src, n), args: [] };
    case "qualified_type":
    case "selector_expression":
      return { name: textOf(src, n).replace(/\s+/g, ""), args: [] };
    case "pointer_type":
    case "parenthesized_type":
    case "type_elem":
    case "type_constraint":
    case "negated_type":
      return toRef(src, n.kids[0]);
    case "generic_type": {
      const base = toRef(src, kid(n, "type"));
      const args = (kid(n, "type_arguments")?.kids ?? []).map((a) => toRef(src, a) ?? { name: "", args: [] });
      return base === undefined ? undefined : { name: base.name, args };
    }
    case "slice_type":
    case "array_type":
    case "implicit_length_array_type":
      return { name: "list", args: [toRef(src, kid(n, "element")) ?? { name: "", args: [] }] };
    case "channel_type":
      return { name: "chan", args: [toRef(src, kid(n, "value")) ?? { name: "", args: [] }] };
    case "map_type":
      return { name: "Map", args: ["key", "value"].map((f) => toRef(src, kid(n, f)) ?? { name: "", args: [] }) };
    case "function_type":
      return { name: "fn", args: [resultRef(src, n) ?? { name: "", args: [] }] };
    default:
      return undefined;
  }
}

export function resultRef(src: string, fn: Syn): Ref | undefined {
  const result = kid(fn, "result");
  if (result?.type !== "parameter_list") return toRef(src, result);
  const parts = result.kids.flatMap((p) => {
    const type = toRef(src, kid(p, "type")) ?? { name: "", args: [] };
    return Array.from({ length: Math.max(1, p.kids.filter((k) => k.field === "name").length) }, () => type);
  });
  return parts.length === 1 ? parts[0] : { name: "()", args: parts };
}

export function toExpr(src: string, n: Syn | undefined): Expr | undefined {
  if (n === undefined) return undefined;
  const typed = (type: Ref | undefined): Expr | undefined => (type === undefined ? undefined : { k: "typed", type });
  switch (n.type) {
    case "identifier":
    case "type_identifier":
    case "package_identifier":
      return { k: "id", name: textOf(src, n) };
    case "selector_expression": {
      const object = toExpr(src, kid(n, "operand"));
      const name = kid(n, "field");
      return object === undefined || name === undefined ? undefined : { k: "member", object, name: textOf(src, name) };
    }
    case "qualified_type":
      return { k: "member", object: { k: "id", name: textOf(src, kid(n, "package") ?? n) }, name: textOf(src, kid(n, "name") ?? n) };
    case "generic_type":
      return toExpr(src, kid(n, "type"));
    case "call_expression": {
      const fn = kid(n, "function");
      const name = fn?.type === "identifier" ? textOf(src, fn) : "";
      const first = kid(n, "arguments")?.kids[0];
      if (name === "new" || name === "make") return typed(toRef(src, first));
      if (name === "append") return toExpr(src, first);
      const callee = toExpr(src, fn);
      return callee === undefined ? undefined : { k: "call", callee };
    }
    case "type_conversion_expression": {
      // `New[int](x)` reads as a conversion until the name is known.
      const callee = toExpr(src, kid(n, "type"));
      return callee === undefined ? typed(toRef(src, kid(n, "type"))) : { k: "call", callee };
    }
    case "composite_literal":
      return typed(toRef(src, kid(n, "type")));
    case "type_assertion_expression":
      return typed(toRef(src, kid(n, "type")));
    case "func_literal":
      return typed({ name: "fn", args: [resultRef(src, n) ?? { name: "", args: [] }] });
    case "index_expression": {
      const value = toExpr(src, kid(n, "operand"));
      return value === undefined ? undefined : { k: "element", value };
    }
    case "slice_expression":
      return toExpr(src, kid(n, "operand"));
    case "unary_expression": {
      const value = toExpr(src, kid(n, "operand"));
      return value !== undefined && src.startsWith("<-", n.start) ? { k: "element", value } : value;
    }
    case "parenthesized_expression":
      return toExpr(src, n.kids[0]);
    default:
      return undefined;
  }
}

export function genericsOf(src: string, list: Syn | undefined): Map<string, Ref | undefined> | undefined {
  if (list === undefined) return undefined;
  const found = new Map<string, Ref | undefined>();
  for (const p of list.kids) {
    const constraint = kid(p, "type");
    const bound = constraint?.kids.length === 1 ? toRef(src, constraint) : undefined;
    for (const k of p.kids) if (k.field === "name") found.set(textOf(src, k), bound);
  }
  return found;
}

export function readGoFile(path: string, src: string, root: Syn): GoFile {
  const file: GoFile = { path, package: "", imports: [], decls: [], methods: [] };
  const uri = (name: string): string => `go://${path}#${name}`;
  const declare = (name: string, kind: Decl["kind"], more: Partial<Decl> = {}): Decl => ({
    name, uri: uri(name), kind, scope: path, members: new Map(), bases: [], ...more,
  });

  const typeDecl = (spec: Syn): void => {
    const label = kid(spec, "name");
    const type = kid(spec, "type");
    if (label === undefined || type === undefined) return;
    const name = textOf(src, label);
    if (spec.type === "type_alias") {
      file.decls.push(declare(name, "alias", { type: toRef(src, type) }));
      return;
    }
    const generics = genericsOf(src, kid(spec, "type_parameters"));
    const decl = declare(name, "type", { generics });
    const member = (key: string, at: Partial<Decl>): void => {
      if (!decl.members.has(key)) decl.members.set(key, { ...declare(`${name}.${key}`, "value", { owner: decl, generics }), name: key, ...at });
    };
    if (type.type === "struct_type") {
      for (const field of kidOf(type, "field_declaration_list")?.kids ?? []) {
        const names = field.kids.filter((k) => k.field === "name");
        const written = toRef(src, kid(field, "type"));
        for (const k of names) member(textOf(src, k), { type: written });
        if (names.length > 0 || written === undefined) continue;
        // An embedded type lends its members and is itself reachable by its name.
        decl.bases.push(written);
        member(written.name.slice(written.name.lastIndexOf(".") + 1), { type: written });
      }
    } else if (type.type === "interface_type") {
      decl.abstract = true;
      for (const k of type.kids) {
        const key = kid(k, "name");
        if (k.type === "method_elem" && key !== undefined) member(textOf(src, key), { kind: "function", type: resultRef(src, k) });
        else if (k.type === "type_elem" && k.kids.length === 1) decl.bases.push(toRef(src, k) ?? { name: "", args: [] });
      }
    } else if (/^(?:type_identifier|qualified_type|generic_type)$/.test(type.type)) {
      // `type Handler other.Handler` has the fields and interface methods of the other, not its methods.
      decl.bases.push(toRef(src, type) ?? { name: "", args: [] });
    } else {
      // A named collection or function type behaves as one when indexed or called.
      decl.type = toRef(src, type);
    }
    file.decls.push(decl);
  };

  for (const n of root.kids) {
    switch (n.type) {
      case "package_clause":
        file.package = textOf(src, n.kids[0] ?? n);
        break;
      case "import_declaration":
        for (const spec of (kidOf(n, "import_spec_list") ?? n).kids) {
          const from = kid(spec, "path");
          if (from === undefined) continue;
          const label = kid(spec, "name");
          file.imports.push({ path: textOf(src, from).slice(1, -1), name: label === undefined ? undefined : textOf(src, label), line: spec.line });
        }
        break;
      case "type_declaration":
        n.kids.forEach(typeDecl);
        break;
      case "function_declaration": {
        const label = kid(n, "name");
        if (label !== undefined) file.decls.push(declare(textOf(src, label), "function", { type: resultRef(src, n), generics: genericsOf(src, kid(n, "type_parameters")) }));
        break;
      }
      case "method_declaration": {
        const label = kid(n, "name");
        const receiver = receiverOf(src, n);
        if (label === undefined || receiver === undefined) break;
        const name = textOf(src, label);
        file.methods.push({ receiver, decl: { ...declare(`${receiver}.${name}`, "function", { type: resultRef(src, n) }), name } });
        break;
      }
      case "var_declaration":
      case "const_declaration":
        for (const spec of n.kids.flatMap((k) => (k.type === "var_spec_list" ? k.kids : [k]))) {
          const names = spec.kids.filter((k) => k.field === "name");
          const values = listed(kid(spec, "value"));
          names.forEach((k, i) => {
            const init = values.length === names.length ? toExpr(src, values[i]) : wrap(toExpr(src, values[0]), i);
            file.decls.push(declare(textOf(src, k), "value", {
              type: toRef(src, kid(spec, "type")),
              value: init === undefined ? undefined : () => ({ expr: init, env: { scope: path } }),
            }));
          });
        }
        break;
    }
  }
  return file;
}

const wrap = (value: Expr | undefined, index: number): Expr | undefined => (value === undefined ? undefined : { k: "item", value, index });

/** Type name of a method's receiver, without pointer or type arguments. */
export function receiverOf(src: string, method: Syn): string | undefined {
  return toRef(src, kid(kid(method, "receiver")?.kids[0] ?? method, "type"))?.name;
}

/** End of the string, rune or comment that starts at `i`, or `i` when none does. */
function skipLiteral(src: string, i: number): number {
  const c = src.charCodeAt(i);
  if (c === 47 /* / */) {
    const next = src.charCodeAt(i + 1);
    const end = next === 47 ? src.indexOf("\n", i) : next === 42 ? src.indexOf("*/", i + 2) + 2 : i;
    return end < i || (next === 42 && end === 1) ? src.length : end;
  }
  if (c === 96 /* ` */) {
    const end = src.indexOf("`", i + 1);
    return end < 0 ? src.length : end + 1;
  }
  if (c !== 34 && c !== 39) return i;
  let j = i + 1;
  while (j < src.length && src.charCodeAt(j) !== c && src.charCodeAt(j) !== 10) j += src.charCodeAt(j) === 92 ? 2 : 1;
  return j + 1;
}

/**
 * The file with function bodies left empty. Other files only need its declarations, and bodies are
 * most of what a parser would read.
 */
export function declarationsOnly(src: string): string {
  const parts: string[] = [];
  let copied = 0;
  let depth = 0;
  let inSignature = false;
  let lineStart = true;
  let word = "";
  for (let i = 0; i < src.length; ) {
    const past = skipLiteral(src, i);
    if (past > i) {
      i = past;
      lineStart = false;
      word = "";
      continue;
    }
    const c = src.charCodeAt(i);
    if (c === 10) {
      lineStart = true;
      // A body opens on the line its signature ends; without one the function is written elsewhere.
      if (depth === 0) inSignature = false;
    } else if (depth === 0 && lineStart && src.startsWith("func", i) && /[\s(]/.test(src[i + 4] ?? "")) {
      inSignature = true;
      lineStart = false;
      word = "";
      i += 4;
      continue;
    } else if (c === 40 || c === 91 || c === 123) {
      if (c === 123 && inSignature && depth === 0 && word !== "interface" && word !== "struct") {
        let open = 1;
        let j = i + 1;
        while (j < src.length && open > 0) {
          const next = skipLiteral(src, j);
          if (next > j) {
            j = next;
            continue;
          }
          const d = src.charCodeAt(j++);
          if (d === 123) open++;
          else if (d === 125) open--;
        }
        parts.push(src.slice(copied, i + 1));
        copied = j - 1;
        i = j;
        inSignature = false;
        lineStart = false;
        word = "";
        continue;
      }
      depth++;
    } else if (c === 41 || c === 93 || c === 125) depth--;
    if ((c | 32) >= 97 && (c | 32) <= 122) word = lineStart || !/\w/.test(src[i - 1] ?? "") ? src[i] as string : word + (src[i] as string);
    else if (c > 32) word = "";
    if (c > 32) lineStart = false;
    i++;
  }
  parts.push(src.slice(copied));
  return parts.join("");
}

/** Go packages of one file view. A package is every file of a directory with the same package name. */
export class Packages {
  private readonly parsed = new Map<string, GoFile | undefined>();
  private readonly texts = new Map<string, string>();
  private readonly found = new Map<string, Map<string, Entity | undefined>>();
  private readonly directories = new Map<string, string | undefined>();
  private readonly packages = new Map<string, GoPackage>();
  private readonly byDirectory = new Map<string, GoPackage | undefined>();
  private readonly modules = new Map<string, Array<{ path: string; directory: string }>>();
  readonly resolver = new NominalResolver({
    separator: ".",
    lookup: (scope, name) => this.lookup(scope, name),
    child: (module, name) => this.packages.get(module)?.decls.get(name),
    isSelf: () => false,
    builtin: (receiver) => (receiver.decl === undefined ? undefined : receiver),
  });

  constructor(private readonly files: RepoFiles) {}

  /** Replaces what is known about a file by the text being indexed. */
  add(path: string, src: string): { root: Syn; file: GoFile } {
    const root = parseSource("go", path, src);
    const before = this.texts.get(path) === src ? this.parsed.get(path) : undefined;
    if (before === undefined && this.found.size > 0) this.found.clear();
    const file = before ?? readGoFile(path, src, root);
    this.parsed.set(path, file);
    this.texts.set(path, src);
    return { root, file };
  }

  private file(path: string): GoFile | undefined {
    if (!this.parsed.has(path)) {
      const text = this.files.read(path);
      if (text === undefined) this.parsed.set(path, undefined);
      else {
        const src = text.replaceAll("\r\n", "\n");
        const brief = declarationsOnly(src);
        this.parsed.set(path, readGoFile(path, brief, parseSource("go", path, brief)));
        this.texts.set(path, src);
      }
    }
    return this.parsed.get(path);
  }

  /** The package `path` belongs to; its external test package is another one. */
  private packageOf(path: string): GoPackage | undefined {
    const own = this.file(path);
    if (own === undefined) return undefined;
    const directory = directoryOf(path);
    const key = `${directory}:${own.package}`;
    const known = this.packages.get(key);
    if (known !== undefined && known.files.includes(own)) return known;
    const names = new Set((this.files.filesIn?.(directory) ?? []).filter((f) => f.endsWith(".go")).map((f) => (directory === "" ? f : `${directory}/${f}`)));
    names.add(path);
    const files = [...names].flatMap((f) => this.file(f) ?? []).filter((f) => f.package === own.package);
    const found: GoPackage = { directory, name: own.package, files, decls: new Map() };
    for (const f of files) for (const d of f.decls) if (!found.decls.has(d.name)) found.decls.set(d.name, d);
    for (const f of files) {
      for (const { receiver, decl } of f.methods) {
        const type = found.decls.get(receiver);
        if (type === undefined) continue;
        decl.owner = type;
        decl.generics = type.generics;
        const before = type.members.get(decl.name);
        if (before === undefined || before.kind === "value") type.members.set(decl.name, decl);
      }
    }
    this.packages.set(key, found);
    return found;
  }

  private packageIn(directory: string): GoPackage | undefined {
    if (!this.byDirectory.has(directory)) {
      const names = (this.files.filesIn?.(directory) ?? []).filter((f) => f.endsWith(".go") && !f.endsWith("_test.go"));
      let found: GoPackage | undefined;
      for (const f of names) {
        const candidate = this.packageOf(directory === "" ? f : `${directory}/${f}`);
        // A generator kept in the directory says `package main`.
        if (candidate !== undefined && (found === undefined || found.name === "main")) found = candidate;
        if (found !== undefined && found.name !== "main") break;
      }
      this.byDirectory.set(directory, found);
    }
    return this.byDirectory.get(directory);
  }

  /** Modules an import in `directory` may name: its own, and those its workspace or `replace` lines point to. */
  private modulesFor(directory: string): Array<{ path: string; directory: string }> {
    const known = this.modules.get(directory);
    if (known !== undefined) return known;
    const found: Array<{ path: string; directory: string }> = [];
    const at = (base: string, name: string): string => (base === "" ? name : `${base}/${name}`);
    const add = (base: string): void => {
      const path = /^\s*module\s+"?([^\s"]+)/m.exec(this.files.read(at(base, "go.mod")) ?? "")?.[1];
      if (path !== undefined && !found.some((m) => m.directory === base)) found.push({ path, directory: base });
    };
    const join = (base: string, relative: string): string => {
      const parts = base === "" ? [] : base.split("/");
      for (const p of relative.split("/")) {
        if (p === "..") parts.pop();
        else if (p !== "." && p !== "") parts.push(p);
      }
      return parts.join("/");
    };
    let own = false;
    for (let dir = directory; ; dir = directoryOf(dir)) {
      if (!own && this.files.isFile(at(dir, "go.mod"))) {
        own = true;
        add(dir);
        for (const m of (this.files.read(at(dir, "go.mod")) ?? "").matchAll(/^\s*(?:replace\s+)?(\S+)(?:\s+v\S+)?\s*=>\s*(\.\.?\/\S*)/gm)) {
          const target = join(dir, m[2] as string);
          if (this.files.isDirectory(target)) found.push({ path: m[1] as string, directory: target });
        }
      }
      if (this.files.isFile(at(dir, "go.work"))) {
        for (const m of (this.files.read(at(dir, "go.work")) ?? "").matchAll(/^\s*(?:use\s+)?(\.\S*)\s*(?:\/\/.*)?$/gm)) add(join(dir, m[1] as string));
        break;
      }
      if (dir === "") break;
    }
    found.sort((a, b) => b.path.length - a.path.length);
    this.modules.set(directory, found);
    return found;
  }

  /** Repo directory of an import path. */
  directoryFor(from: string, importPath: string): string | undefined {
    const key = `${directoryOf(from)}\0${importPath}`;
    if (!this.directories.has(key)) this.directories.set(key, this.findDirectory(from, importPath));
    return this.directories.get(key);
  }

  private findDirectory(from: string, importPath: string): string | undefined {
    for (const m of this.modulesFor(directoryOf(from))) {
      if (importPath !== m.path && !importPath.startsWith(`${m.path}/`)) continue;
      const rest = importPath.slice(m.path.length + 1);
      const directory = [m.directory, rest].filter((p) => p !== "").join("/");
      if (directory === "" || this.files.isDirectory(directory)) return directory;
    }
    return undefined;
  }

  private lookup(path: string, name: string): Entity | undefined {
    let names = this.found.get(path);
    if (names === undefined) this.found.set(path, (names = new Map()));
    if (names.has(name)) return names.get(name);
    const entity = this.search(path, name);
    names.set(name, entity);
    return entity;
  }

  private search(path: string, name: string): Entity | undefined {
    const file = this.file(path);
    if (file === undefined) return undefined;
    for (const i of file.imports) {
      if (i.name === "_" || (i.name !== undefined && i.name !== name && i.name !== ".")) continue;
      // Skip the lookup when the path cannot give this name.
      const directory = this.directoryFor(path, i.path);
      const target = directory === undefined ? undefined : this.packageIn(directory);
      if (target === undefined) continue;
      if (i.name === ".") {
        const found = target.decls.get(name);
        if (found !== undefined) return found;
      } else if (i.name === name || target.name === name) return { module: `${target.directory}:${target.name}` };
    }
    return this.packageOf(path)?.decls.get(name);
  }

  /** Interfaces of the same package that a type has every method of. */
  implementedBy(path: string, type: Decl): Decl[] {
    const own = this.packageOf(path);
    if (own === undefined || type.members.size === 0) return [];
    return [...own.decls.values()].filter((d) => {
      if (d.abstract !== true || d.members.size === 0 || d.bases.length > 0) return false;
      return [...d.members.keys()].every((name) => this.resolver.member(type, name)?.kind === "function");
    });
  }

  /** Name shared by every file of the package. */
  packageUri(path: string): string {
    const own = this.packageOf(path);
    return `go-pkg://${own?.directory ?? directoryOf(path)}${own?.name.endsWith("_test") === true ? "#test" : ""}`;
  }
}
