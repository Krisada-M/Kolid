import {
  CALL_SIGNATURE,
  UNION,
  type Decl,
  type Expr,
  type Member,
  type ModuleModel,
  type Signature,
  type TypeRef,
} from "./module-model.js";

/** A type found in the repo (`file` set) or a built-in such as `Promise`. */
export interface Type {
  file?: string | undefined;
  name: string;
  args: Array<Type | undefined>;
}

export interface FoundDecl {
  file: string;
  decl: Decl;
}

export interface FoundMember {
  file: string;
  owner: string;
  member: Member;
}

export interface Local {
  type?: TypeRef | undefined;
  init?: Expr | undefined;
  /** Where `init` is evaluated. */
  env: Env;
  /** Type taken from the function type a callback is passed or assigned to. */
  contextual?: { ref: TypeRef; file: string } | undefined;
}

export interface Env {
  file: string;
  /** Declaration that `this` refers to. */
  self?: string | undefined;
  local?: ((name: string) => Local | undefined) | undefined;
}

type Entity = { module: string } | FoundDecl;

const MAX_DEPTH = 24;
/** Methods of `Array`, `Set` or `Map` that hand back one element. */
const ELEMENT_RETURNS = new Set(["find", "findLast", "pop", "shift", "at", "get"]);
const SAME_RETURNS = new Set(["filter", "slice", "concat", "reverse", "sort", "splice", "toSorted", "toReversed", "values"]);
export const ELEMENT_CALLBACKS = new Set([
  "forEach", "map", "filter", "find", "findLast", "findIndex", "some", "every", "flatMap", "sort", "toSorted",
]);

/**
 * Answers "which declaration is this?" from syntax alone. It follows imports, barrels, class
 * hierarchies, written types and simple initialisers, and gives `undefined` instead of guessing.
 */
export class TypeResolver {
  private depth = 0;
  private readonly exports = new Map<string, Entity | undefined>();

  constructor(
    private readonly model: (file: string) => ModuleModel | undefined,
    private readonly resolvePath: (from: string, specifier: string) => string | undefined,
  ) {}

  private guard<T>(run: () => T | undefined): T | undefined {
    if (this.depth >= MAX_DEPTH) return undefined;
    this.depth++;
    try {
      return run();
    } finally {
      this.depth--;
    }
  }

  /** What a module-level name means in `file`. */
  entity(file: string, name: string): Entity | undefined {
    const model = this.model(file);
    const decl = model?.decls.get(name);
    if (decl !== undefined) return { file, decl };
    const imp = model?.imports.get(name);
    if (imp === undefined) return undefined;
    const target = this.resolvePath(file, imp.specifier);
    if (target === undefined) return undefined;
    return imp.imported === "*" ? { module: target } : this.exported(target, imp.imported);
  }

  exported(file: string, name: string): Entity | undefined {
    const key = `${file}#${name}`;
    if (this.exports.has(key)) return this.exports.get(key);
    const found = this.findExport(file, name, new Set());
    // A search cut short by the depth limit may succeed from another starting point.
    if (found !== undefined || this.depth < MAX_DEPTH / 2) this.exports.set(key, found);
    return found;
  }

  private findExport(file: string, name: string, seen: Set<string>): Entity | undefined {
    const key = `${file}#${name}`;
    const model = this.model(file);
    if (model === undefined || seen.has(key)) return undefined;
    seen.add(key);
    const local = model.exports.get(name);
    if (local !== undefined) {
      const found = this.guard(() => this.entity(file, local));
      if (found !== undefined) return found;
    }
    for (const r of model.reexports) {
      if (r.exported !== name && !(r.exported === undefined && name !== "default")) continue;
      const target = this.resolvePath(file, r.specifier);
      if (target === undefined) continue;
      if (r.exported === name && r.imported === "*") return { module: target };
      const found = this.findExport(target, r.exported === undefined ? name : r.imported, seen);
      if (found !== undefined) return found;
    }
    // CommonJS assigns exports in ways this model does not read; the declaration is still there.
    const decl = model.exports.size === 0 && model.reexports.length === 0 ? model.decls.get(name) : undefined;
    return decl === undefined ? undefined : { file, decl };
  }

  private named(file: string, dotted: string): FoundDecl | undefined {
    const [head = "", ...rest] = dotted.split(".");
    let cur = this.entity(file, head);
    for (const part of rest) {
      if (cur === undefined || !("module" in cur)) return undefined;
      cur = this.exported(cur.module, part);
    }
    return cur === undefined || "module" in cur ? undefined : cur;
  }

  resolveType(ref: TypeRef | undefined, env: Env): Type | undefined {
    if (ref === undefined || ref.fn !== undefined || ref.name === "" || ref.name === UNION) return undefined;
    return this.guard(() => {
      if (ref.name === "this") return this.selfType(env);
      const found = this.named(env.file, ref.name);
      if (found === undefined) return { name: ref.name, args: ref.args.map((a) => this.resolveType(a, env)) };
      const { decl, file } = found;
      if (decl.kind === "type_alias" && decl.members.size === 0 && decl.bases.length === 1) {
        return this.resolveType(decl.bases[0], { file });
      }
      return { file, name: decl.name, args: [] };
    });
  }

  private selfType(env: Env): Type | undefined {
    return env.self === undefined ? undefined : { file: env.file, name: env.self, args: [] };
  }

  private declOf(type: Type | undefined): FoundDecl | undefined {
    if (type?.file === undefined) return undefined;
    const decl = this.model(type.file)?.decls.get(type.name);
    return decl === undefined ? undefined : { file: type.file, decl };
  }

  /** Base classes and interfaces, nearest first. */
  parents(found: FoundDecl): FoundDecl[] {
    return [...found.decl.bases, ...found.decl.implemented].flatMap((ref) => {
      const type = this.resolveType(ref, { file: found.file });
      return this.declOf(type) ?? [];
    });
  }

  member(type: Type | undefined, name: string, seen = new Set<Decl>()): FoundMember | undefined {
    const found = this.declOf(type);
    if (found === undefined || seen.has(found.decl)) return undefined;
    seen.add(found.decl);
    const own = found.decl.members.get(name);
    if (own !== undefined) return { file: found.file, owner: found.decl.name, member: own };
    for (const p of this.parents(found)) {
      const up = this.member({ file: p.file, name: p.decl.name, args: [] }, name, seen);
      if (up !== undefined) return up;
    }
    return undefined;
  }

  /** The function, class or method an expression names. */
  target(e: Expr, env: Env): FoundDecl | FoundMember | undefined {
    return this.guard(() => {
      if (e.k === "id") {
        const local = env.local?.(e.name);
        if (local !== undefined) {
          // `const { run } = await import("./run")`
          const init = local.init;
          return init?.k === "member" && this.moduleOf(init.object, local.env) !== undefined ? this.target(init, local.env) : undefined;
        }
        const found = this.entity(env.file, e.name);
        return found === undefined || "module" in found ? undefined : found;
      }
      if (e.k === "super") return this.superclass(env);
      if (e.k !== "member") return undefined;
      const mod = this.moduleOf(e.object, env);
      if (mod !== undefined) {
        const found = this.exported(mod, e.name);
        return found === undefined || "module" in found ? undefined : found;
      }
      return this.member(this.typeOf(e.object, env), e.name);
    });
  }

  private superclass(env: Env): FoundDecl | undefined {
    const self = this.declOf(this.selfType(env));
    const base = self?.decl.bases[0];
    return self === undefined || base === undefined ? undefined : this.declOf(this.resolveType(base, { file: self.file }));
  }

  private moduleOf(e: Expr, env: Env): string | undefined {
    if (e.k === "module") return this.resolvePath(env.file, e.specifier);
    if (e.k === "await") return this.moduleOf(e.value, env);
    if (e.k !== "id") return undefined;
    const local = env.local?.(e.name);
    if (local !== undefined) return local.init === undefined ? undefined : this.guard(() => this.moduleOf(local.init as Expr, local.env));
    const found = this.entity(env.file, e.name);
    return found !== undefined && "module" in found ? found.module : undefined;
  }

  typeOf(e: Expr | undefined, env: Env): Type | undefined {
    if (e === undefined) return undefined;
    return this.guard(() => {
      switch (e.k) {
        case "this":
          return this.selfType(env);
        case "super": {
          const base = this.superclass(env);
          return base === undefined ? undefined : { file: base.file, name: base.decl.name, args: [] };
        }
        case "typed":
          return this.resolveType(e.type, env);
        case "await": {
          const t = this.typeOf(e.value, env);
          return t?.file === undefined && (t?.name === "Promise" || t?.name === "PromiseLike") ? t.args[0] : t;
        }
        case "element":
          return elementOf(this.typeOf(e.value, env));
        case "id": {
          const local = env.local?.(e.name);
          if (local !== undefined) {
            if (local.type !== undefined) return this.resolveType(local.type, local.env);
            if (local.contextual !== undefined) return this.resolveType(local.contextual.ref, { file: local.contextual.file });
            return this.typeOf(local.init, local.env);
          }
          const found = this.entity(env.file, e.name);
          return found === undefined || "module" in found ? undefined : this.valueType(found);
        }
        case "member": {
          const target = this.target(e, env);
          if (target === undefined) return undefined;
          if ("decl" in target) return this.valueType(target);
          if (target.member.callable) return undefined;
          return this.memberType(target);
        }
        case "new": {
          const cls = this.target(e.callee, env);
          if (cls !== undefined) return "decl" in cls && cls.decl.kind === "class" ? { file: cls.file, name: cls.decl.name, args: [] } : undefined;
          return e.callee.k === "id" && env.local?.(e.callee.name) === undefined ? { name: e.callee.name, args: [] } : undefined;
        }
        case "call": {
          const fn = this.target(e.callee, env);
          if (fn === undefined) return this.builtinCall(e.callee, env);
          if ("decl" in fn) {
            if (fn.decl.kind === "const") return this.returnsOf(fn.decl.type, fn.file);
            return this.resolveType(fn.decl.type, { file: fn.file }) ?? this.typeOf(fn.decl.init, { file: fn.file });
          }
          if (fn.member.type?.name === "this" && e.callee.k === "member") return this.typeOf(e.callee.object, env);
          return this.memberType(fn);
        }
        case "module":
        case "tuple":
          return undefined;
      }
    });
  }

  private returnsOf(ref: TypeRef | undefined, file: string): Type | undefined {
    const sig = this.signature(ref, file);
    return sig === undefined ? undefined : this.resolveType(sig.fn.returns, { file: sig.file });
  }

  private memberType(found: FoundMember): Type | undefined {
    const env = { file: found.file, self: found.owner };
    return this.resolveType(found.member.type, env) ?? this.typeOf(found.member.init, env);
  }

  private valueType({ file, decl }: FoundDecl): Type | undefined {
    if (decl.kind === "function") return undefined;
    if (decl.kind !== "const") return { file, name: decl.name, args: [] };
    const written = this.resolveType(decl.type, { file });
    // An object literal answers for its own members even when it also has a written type.
    if (decl.members.size > 0 && written?.file === undefined) return { file, name: decl.name, args: [] };
    return written ?? this.typeOf(decl.init, { file });
  }

  private builtinCall(callee: Expr, env: Env): Type | undefined {
    if (callee.k !== "member") return undefined;
    const receiver = this.typeOf(callee.object, env);
    if (receiver === undefined || receiver.file !== undefined) return undefined;
    if (ELEMENT_RETURNS.has(callee.name)) return elementOf(receiver);
    return SAME_RETURNS.has(callee.name) ? receiver : undefined;
  }

  /** The function type `ref` stands for, looking through aliases, unions and callable interfaces. */
  signature(ref: TypeRef | undefined, file: string): { fn: Signature; file: string } | undefined {
    if (ref === undefined) return undefined;
    return this.guard(() => {
      if (ref.fn !== undefined) return { fn: ref.fn, file };
      if (ref.name === UNION) {
        for (const part of ref.args) {
          const found = this.signature(part, file);
          if (found !== undefined) return found;
        }
        return undefined;
      }
      const found = this.named(file, ref.name);
      if (found === undefined) return undefined;
      const own = found.decl.members.get(CALL_SIGNATURE);
      if (own !== undefined) return { fn: { params: own.params ?? [], returns: own.type }, file: found.file };
      if (found.decl.kind !== "type_alias" && found.decl.kind !== "interface") return undefined;
      for (const base of found.decl.bases) {
        const up = this.signature(base, found.file);
        if (up !== undefined) return up;
      }
      return undefined;
    });
  }
}

export function elementOf(type: Type | undefined): Type | undefined {
  if (type === undefined || type.file !== undefined) return undefined;
  return /^(Map|ReadonlyMap|WeakMap|Record)$/.test(type.name)
    ? type.args[1]
    : /^(Array|ReadonlyArray|Set|ReadonlySet|Iterable|IterableIterator)$/.test(type.name)
      ? type.args[0]
      : undefined;
}
