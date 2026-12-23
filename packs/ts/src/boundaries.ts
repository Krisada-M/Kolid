import type { CanonicalEdge } from "@kolid/kernel/graph-types";
import { kid, type Syn } from "@kolid/syntax";

const ENV_OBJECT = /^(?:process\.env|import\.meta\.env|Bun\.env)$/;
const CLIENT = /^(?:axios|ky|got|superagent)$/;
const VERB = /^(?:get|post|put|patch|delete|head|options)$/i;

/** Names read across a boundary no compiler checks: environment variables, config keys and HTTP endpoints. */
export function boundaryUses(src: string, root: Syn, ownerAt: (line: number) => string): CanonicalEdge[] {
  if (!/\benv\b|\bfetch\b|axios|\bky\b|\bgot\b|superagent|\.(?:GET|POST|PUT|PATCH|DELETE)\(|["']config["']/.test(src)) return [];
  const edges: CanonicalEdge[] = [];
  const env: Array<{ name: string; line: number; required: boolean }> = [];
  const usesNodeConfig = /(?:from\s+|require\()["']config["']/.test(src);
  const text = (n: Syn | undefined): string => (n === undefined ? "" : src.slice(n.start, n.end));
  const literal = (n: Syn | undefined): string | undefined => (n?.type === "string" ? text(n).slice(1, -1) : undefined);
  const use = (targetUri: string, kind: string, line: number, certain = true): void => {
    edges.push({
      sourceUri: ownerAt(line), targetUri, kind, line,
      provenance: certain ? "cross_boundary_exact" : "cross_boundary_inferred", confidence: certain ? 0.95 : 0.6,
    });
  };

  // Which server a path belongs to is not known here, so endpoints and config keys only ever warn.
  /** The path of a URL without its base address, with `{}` for each interpolated segment. */
  const pathOf = (n: Syn | undefined): string | undefined => {
    if (n === undefined) return undefined;
    let url = literal(n);
    if (n.type === "template_string") {
      url = text(n);
      for (const k of [...n.kids].reverse()) {
        if (k.type === "template_substitution") url = url.slice(0, k.start - n.start) + "{}" + url.slice(k.end - n.start);
      }
      url = url.slice(1, -1);
    }
    if (url === undefined) return undefined;
    const bare = url.replace(/^(?:\{\}|https?:\/\/[^/]+)(?=\/)/, "").replace(/[?#].*$/, "");
    if (!bare.startsWith("/") || bare.split("/").some((s) => s.includes("{}") && s !== "{}")) return undefined;
    return bare.replace(/(.)\/+$/, "$1").replace(/\{[^}]*\}/g, "{}");
  };

  /** Whether the code around a read breaks when the variable is missing. */
  const required = (n: Syn, parent: Syn | undefined): boolean => {
    if (parent?.type === "non_null_expression") return true;
    if (parent?.type === "as_expression") return !/undefined|any|unknown/.test(src.slice(n.end, parent.end));
    return parent?.type === "member_expression" && kid(parent, "object") === n && /^\s*\./.test(src.slice(n.end, parent.end));
  };

  const visit = (n: Syn, parent: Syn | undefined): void => {
    if (n.type === "member_expression" && ENV_OBJECT.test(text(kid(n, "object")))) {
      const written = parent?.type === "assignment_expression" && kid(parent, "left") === n;
      const name = text(kid(n, "property"));
      if (!written && /^\w+$/.test(name)) env.push({ name, line: n.line, required: required(n, parent) });
    } else if (n.type === "subscript_expression" && ENV_OBJECT.test(text(kid(n, "object")))) {
      const name = literal(kid(n, "index"));
      if (name !== undefined) env.push({ name, line: n.line, required: required(n, parent) });
    } else if (n.type === "variable_declarator" && ENV_OBJECT.test(text(kid(n, "value")))) {
      for (const k of kid(n, "name")?.kids ?? []) {
        const name = /^\w+/.exec(text(k))?.[0];
        if (name !== undefined && k.type !== "rest_pattern") env.push({ name, line: k.line, required: false });
      }
    } else if (n.type === "call_expression") {
      const callee = text(kid(n, "function"));
      const args = kid(n, "arguments")?.kids ?? [];
      const [receiver = "", method = ""] = /^([\w$.]+)\.([\w$]+)$/.exec(callee)?.slice(1) ?? [];
      if (callee === "Deno.env.get") {
        const name = literal(args[0]);
        if (name !== undefined) env.push({ name, line: n.line, required: parent?.type === "non_null_expression" });
      } else if (usesNodeConfig && callee === "config.get") {
        const key = literal(args[0]);
        if (key !== undefined) use(`config://${key}`, "reads_config", n.line, false);
      } else if (/^(?:(?:window|globalThis|self)\.)?fetch$/.test(callee)) {
        const target = pathOf(args[0]);
        const options = text(args[1]);
        const verb = /\bmethod\s*:\s*["'](\w+)["']/.exec(options)?.[1] ?? (args[1] === undefined || (args[1].type === "object" && !/\bmethod\b|\.\.\./.test(options)) ? "GET" : undefined);
        if (target !== undefined && verb !== undefined) use(`endpoint://${verb.toUpperCase()} ${target}`, "uses_endpoint", n.line, false);
      } else if (VERB.test(method) && (CLIENT.test(receiver) || method === method.toUpperCase())) {
        const target = pathOf(args[0]);
        if (target !== undefined) use(`endpoint://${method.toUpperCase()} ${target}`, "uses_endpoint", n.line, false);
      }
    }
    for (const k of n.kids) visit(k, n);
  };
  visit(root, undefined);

  // One guarded read shows the code knows the variable may be missing.
  const guarded = new Set(env.filter((e) => !e.required).map((e) => e.name));
  for (const e of env) use(`env://${e.name}`, guarded.has(e.name) ? "reads_env_optional" : "reads_env", e.line);
  return edges;
}
