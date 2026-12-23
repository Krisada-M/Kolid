/**
 * Name resolution shared by languages whose types are declared by name. Each language says what a
 * name means in a scope; following values, members and base types from there is the same for all.
 */

/**
 * A written type. A tuple is named `()`, a function type `fn` with its result as only argument, and
 * a value that has the members of several types `+`.
 */
export interface Ref {
  name: string;
  args: Ref[];
  /** Where the name is looked up, when that is not where the type is used. */
  scope?: string | undefined;
}

/** The part of an expression that decides what it is. */
export type Expr =
  | { k: "id"; name: string }
  | { k: "member"; object: Expr; name: string }
  | { k: "call"; callee: Expr }
  /** One element of a collection, or the value inside a wrapper. */
  | { k: "element"; value: Expr }
  /** One position of a tuple; the value itself when it is no tuple. */
  | { k: "item"; value: Expr; index: number }
  | { k: "typed"; type: Ref };

export interface Decl {
  name: string;
  uri: string;
  kind: "function" | "type" | "value" | "alias";
  /** Where names in this declaration are looked up. */
  scope: string;
  /** Type whose member this is. */
  owner?: Decl | undefined;
  members: Map<string, Decl>;
  bases: Ref[];
  /** An interface: its functions have no body of their own. */
  abstract?: boolean | undefined;
  /** Result of a function, type of a value, target of an alias. */
  type?: Ref | undefined;
  /** Bounds of its type parameters. */
  generics?: Map<string, Ref | undefined> | undefined;
  /** What the value is initialised with, or the function returns when no type is written. */
  value?: (() => { expr: Expr; env: Env } | undefined) | undefined;
}

export type Entity = { module: string } | Decl;

export interface Local {
  type?: Ref | undefined;
  init?: Expr | undefined;
  /** What the name itself stands for, such as a nested function. */
  entity?: Entity | undefined;
  /** Where `type` and `init` are read. */
  env: Env;
  /** Another binding of the name, asked when this one says nothing. */
  next?: Local | undefined;
}

export interface Env {
  scope: string;
  self?: Decl | undefined;
  generics?: Map<string, Ref | undefined> | undefined;
  local?: ((name: string) => Local | undefined) | undefined;
}

export interface Type {
  decl?: Decl | undefined;
  /** Name of a type declared outside the repository. */
  name: string;
  args: Array<Type | undefined>;
}

export interface Language {
  /** What a bare name means at the top level of a scope. */
  lookup(scope: string, name: string): Entity | undefined;
  /** What `name` is inside a module or package. */
  child(module: string, name: string): Entity | undefined;
  /** Names of the current type, such as `Self`. */
  isSelf(name: string): boolean;
  /** Result of a method of a type from outside the repository. */
  builtin?(receiver: Type, method: string): Type | undefined;
  /** Whether a function that a type does not declare itself still returns one of the type. */
  makes?(name: string): boolean;
  separator: string;
}

const MAX_DEPTH = 40;

export class NominalResolver {
  private depth = 0;

  constructor(private readonly language: Language) {}

  private guard<T>(run: () => T | undefined): T | undefined {
    if (this.depth >= MAX_DEPTH) return undefined;
    this.depth++;
    try {
      return run();
    } finally {
      if (--this.depth === 0) this.known.clear();
    }
  }

  /**
   * Types found while answering one question. A call asks for its receiver both to find the method and
   * to know what a built-in returns, which would double the work at every link of a chain.
   */
  private readonly known = new Map<Expr, Map<Env, Type | undefined>>();

  /** The module, type, function or value an expression names. */
  entity(e: Expr, env: Env): Entity | undefined {
    return this.guard(() => {
      if (e.k === "id") {
        const local = env.local?.(e.name);
        if (local !== undefined) return local.entity;
        if (this.language.isSelf(e.name) && env.self !== undefined) return env.self;
        return this.dealias(this.language.lookup(env.scope, e.name));
      }
      if (e.k !== "member") return undefined;
      const object = this.entity(e.object, env);
      if (object !== undefined) {
        if ("module" in object) return this.dealias(this.language.child(object.module, e.name));
        if (object.kind === "type") return this.member(object, e.name);
        // Fields of an enum variant.
        const own = object.members.get(e.name);
        if (own !== undefined) return own;
      }
      const type = this.typeOf(e.object, env);
      return type?.decl === undefined ? undefined : this.member(type.decl, e.name);
    });
  }

  /** The type an alias stands for, when it is one type of this repository. */
  private dealias(found: Entity | undefined): Entity | undefined {
    if (found === undefined || "module" in found || found.kind !== "alias") return found;
    return this.guard(() => this.resolve(found.type, { scope: found.scope })?.decl);
  }

  resolve(ref: Ref | undefined, env: Env): Type | undefined {
    if (ref === undefined || ref.name === "") return undefined;
    return this.guard(() => {
      if (ref.scope !== undefined && ref.scope !== env.scope) return this.resolve({ ...ref, scope: undefined }, { ...env, scope: ref.scope });
      if (ref.name === "+") {
        const decl: Decl = { name: "+", uri: "", kind: "type", scope: env.scope, members: new Map(), bases: ref.args };
        return { decl, name: "+", args: [] };
      }
      const args = (): Array<Type | undefined> => ref.args.map((a) => this.resolve(a, env));
      if (ref.name === "()" || ref.name === "fn") return { name: ref.name, args: args() };
      if (this.language.isSelf(ref.name) && env.self !== undefined) return { decl: env.self, name: env.self.name, args: [] };
      if (env.generics?.has(ref.name) === true) return this.resolve(env.generics.get(ref.name), { ...env, generics: undefined });
      const parts = ref.name.split(this.language.separator);
      const path = parts.slice(1).reduce<Expr>((object, name) => ({ k: "member", object, name }), { k: "id", name: parts[0] as string });
      const found = this.lookupPath(path, env);
      if (found === undefined || "module" in found) return { name: ref.name, args: args() };
      if (found.kind === "alias") return this.resolve(found.type, { scope: found.scope });
      return found.kind === "type" ? { decl: found, name: found.name, args: args() } : undefined;
    });
  }

  private lookupPath(e: Expr, env: Env): Entity | undefined {
    if (e.k === "id") return this.language.isSelf(e.name) ? env.self : this.language.lookup(env.scope, e.name);
    if (e.k !== "member") return undefined;
    const object = this.lookupPath(e.object, env);
    if (object === undefined) return undefined;
    return "module" in object ? this.language.child(object.module, e.name) : object.members.get(e.name);
  }

  /** A member of a type or of what it extends, embeds or implements. */
  member(type: Decl, name: string, seen = new Set<Decl>()): Decl | undefined {
    if (seen.has(type)) return undefined;
    seen.add(type);
    const own = type.members.get(name);
    if (own !== undefined) return own;
    for (const base of this.bases(type)) {
      const found = this.member(base, name, seen);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  bases(type: Decl): Decl[] {
    return type.bases.flatMap((ref) => this.resolve(ref, { scope: type.scope })?.decl ?? []);
  }

  /** What a named collection or function type is made of. */
  private underlying(type: Type | undefined): Type | undefined {
    if (type?.decl?.type === undefined || type.decl.kind !== "type") return type;
    return this.resolve(type.decl.type, this.envOf(type.decl)) ?? type;
  }

  private envOf(decl: Decl): Env {
    return { scope: decl.scope, self: decl.owner, generics: decl.generics };
  }

  private valueOf(decl: Decl): Type | undefined {
    const written = this.resolve(decl.type, this.envOf(decl));
    if (written !== undefined) return written;
    const value = decl.value?.();
    return value === undefined ? undefined : this.typeOf(value.expr, value.env);
  }

  typeOf(e: Expr | undefined, env: Env): Type | undefined {
    if (e === undefined) return undefined;
    return this.guard(() => {
      const seen = this.known.get(e);
      if (seen?.has(env) === true) return seen.get(env);
      const type = this.find(e, env);
      const now = this.known.get(e) ?? new Map<Env, Type | undefined>();
      this.known.set(e, now.set(env, type));
      return type;
    });
  }

  private find(e: Expr, env: Env): Type | undefined {
    return this.guard(() => {
      switch (e.k) {
        case "typed":
          return this.resolve(e.type, env);
        case "element":
          return elementOf(this.underlying(this.typeOf(e.value, env)));
        case "item": {
          const type = this.typeOf(e.value, env);
          return type?.name === "()" && type.decl === undefined ? type.args[e.index] : e.index === 0 ? type : undefined;
        }
        case "id": {
          const local = env.local?.(e.name);
          if (local !== undefined && local.entity === undefined) {
            for (let l: Local | undefined = local; l !== undefined; l = l.next) {
              const type = this.resolve(l.type, l.env) ?? this.typeOf(l.init, l.env);
              if (type !== undefined) return type;
            }
            return undefined;
          }
          const found = this.entity(e, env);
          return found !== undefined && !("module" in found) && found.kind === "value" ? this.valueOf(found) : undefined;
        }
        case "member": {
          const found = this.entity(e, env);
          if (found === undefined || "module" in found) return undefined;
          return found.kind === "value" ? this.valueOf(found) : undefined;
        }
        case "call": {
          const found = this.entity(e.callee, env);
          if (found === undefined) {
            const fn = this.underlying(this.typeOf(e.callee, env));
            if (fn?.name === "fn") return fn.args[0];
            if (e.callee.k !== "member") return undefined;
            const holder = this.entity(e.callee.object, env);
            if (holder !== undefined && !("module" in holder) && holder.kind === "type") {
              return this.language.makes?.(e.callee.name) === true ? { decl: holder, name: holder.name, args: [] } : undefined;
            }
            const receiver = this.typeOf(e.callee.object, env);
            return receiver === undefined ? undefined : this.language.builtin?.(receiver, e.callee.name);
          }
          if ("module" in found) return undefined;
          if (found.kind === "type") return { decl: found, name: found.name, args: [] };
          const type = this.valueOf(found);
          if (found.kind === "value") {
            const fn = this.underlying(type);
            return fn?.name === "fn" ? fn.args[0] : undefined;
          }
          if (type !== undefined || e.callee.k !== "member" || this.language.builtin === undefined) return type;
          const receiver = this.typeOf(e.callee.object, env);
          return receiver === undefined ? undefined : this.language.builtin(receiver, e.callee.name);
        }
      }
    });
  }
}

const KEYED = /^(?:Map|HashMap|BTreeMap|IndexMap|dict|Dict|defaultdict|OrderedDict|Mapping|MutableMapping)$/;

/** Values of a map, elements of anything else with one type argument. */
export function elementOf(type: Type | undefined): Type | undefined {
  if (type === undefined || type.decl !== undefined) return undefined;
  const name = type.name.slice(type.name.search(/\w+$/));
  return KEYED.test(name) ? type.args[1] : type.args[0];
}
