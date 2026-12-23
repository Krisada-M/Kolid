import { kid, kidOf, type Env, type Expr, type Local, type Syn } from "@kolid/syntax";
import { textOf, toExpr, toRef, type PyModule } from "./module.js";

/** Python names belong to the whole function, so one pass over the body finds them all. */
export function bindLocals(module: PyModule, fn: Syn, env: Env, vars: Map<string, Local>, marks: string[]): void {
  const { src } = module;
  const set = (name: string, local: Local): void => {
    const known = vars.get(name);
    // The first binding that says something wins; a later one rarely changes the type.
    if (known === undefined || (known.type === undefined && known.init === undefined && known.entity === undefined)) vars.set(name, local);
    else if (known.entity === undefined && known.next === undefined && local.init !== undefined) vars.set(name, { ...known, next: local });
  };
  const bind = (target: Syn | undefined, init: Expr | undefined): void => {
    if (target === undefined) return;
    if (target.type === "identifier") set(textOf(src, target), { init, env });
    else if (/^(?:pattern_list|tuple_pattern|list_pattern|tuple|list|expression_list)$/.test(target.type)) {
      target.kids.forEach((k, index) => bind(k, init === undefined ? undefined : { k: "item", value: init, index }));
    } else if (target.type === "as_pattern_target" || target.type === "list_splat_pattern") bind(target.kids[0], target.type === "as_pattern_target" ? init : undefined);
  };

  const params = kid(fn, "parameters")?.kids ?? [];
  params.forEach((p, i) => {
    const name = p.type === "identifier" ? p : kid(p, "name") ?? p.kids.find((k) => k.type === "identifier") ?? p.kids[0]?.kids[0];
    if (name === undefined) return;
    const label = textOf(src, name);
    if (i === 0 && env.self !== undefined && fn.type === "function_definition" && !marks.includes("staticmethod")) {
      // `cls` is the class itself, `self` a value of it.
      const isClass = marks.includes("classmethod") || label === "cls" || label === "mcs";
      vars.set(label, isClass ? { entity: env.self, env } : { type: { name: "Self", args: [] }, env: { scope: env.scope, self: env.self } });
      return;
    }
    const splat = p.kids.some((k) => /splat_pattern$/.test(k.type)) || /splat_pattern$/.test(p.type);
    const type = toRef(src, kid(p, "type"));
    vars.set(label, { type: splat && type !== undefined ? { name: "list", args: [type] } : type, init: type === undefined ? toExpr(src, kid(p, "value")) : undefined, env });
  });

  const visit = (n: Syn): void => {
    switch (n.type) {
      case "function_definition":
      case "class_definition":
      case "lambda":
        return;
      case "assignment": {
        const left = kid(n, "left");
        const type = toRef(src, kid(n, "type"));
        if (left?.type === "identifier" && type !== undefined) vars.set(textOf(src, left), { type, env });
        else bind(left, toExpr(src, kid(n, "right")));
        break;
      }
      case "named_expression":
        bind(kid(n, "name"), toExpr(src, kid(n, "value")));
        break;
      case "for_statement":
      case "for_in_clause": {
        const right = kid(n, "right");
        const callee = right?.type === "call" ? textOf(src, kid(right, "function") as Syn) : "";
        const first = right?.type === "call" ? kid(right, "arguments")?.kids[0] : undefined;
        const left = kid(n, "left");
        if (callee === "enumerate" && left !== undefined && left.kids.length === 2) {
          const value = toExpr(src, first);
          bind(left.kids[0], undefined);
          bind(left.kids[1], value === undefined ? undefined : { k: "element", value });
        } else {
          const value = toExpr(src, /^(?:reversed|sorted|list|set|tuple|iter)$/.test(callee) ? first : right);
          bind(left, value === undefined ? undefined : { k: "element", value });
        }
        break;
      }
      case "with_item": {
        const pattern = kidOf(n, "as_pattern");
        const value = toExpr(src, pattern?.kids[0]);
        const target = pattern === undefined ? undefined : kid(pattern, "alias");
        bind(target, value === undefined ? undefined : { k: "call", callee: { k: "member", object: value, name: "__enter__" } });
        break;
      }
      case "except_clause": {
        const pattern = kidOf(n, "as_pattern");
        const type = toRef(src, pattern?.kids[0]);
        const target = pattern === undefined ? undefined : kid(pattern, "alias")?.kids[0];
        if (target !== undefined) set(textOf(src, target), { type, env });
        break;
      }
      case "global_statement":
      case "nonlocal_statement":
        for (const k of n.kids) globals.add(textOf(src, k));
        return;
    }
    n.kids.forEach(visit);
  };
  const globals = new Set<string>();
  const body = kid(fn, "body");
  if (body !== undefined) visit(body);
  for (const name of globals) vars.delete(name);
}

/** Environment inside `fn`, on top of the one around it. */
export function bodyScope(module: PyModule, fn: Syn, around: Env, marks: string[]): Env {
  const vars = new Map<string, Local>();
  const env: Env = { ...around, local: (name) => vars.get(name) ?? around.local?.(name) };
  bindLocals(module, fn, env, vars, marks);
  return env;
}
