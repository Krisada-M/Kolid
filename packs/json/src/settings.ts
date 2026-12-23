import { basename } from "node:path";
import type { CanonicalEdge } from "@kolid/kernel/graph-types";

/** Lists of the variables a project needs. Real `.env` files are never read. */
export const ENV_TEMPLATES = [".env.example", ".env.sample", ".env.template", ".env.dist", "env.example"] as const;
const OPENAPI_YAML = /^[\w.-]*(?:openapi|swagger)[\w.-]*\.ya?ml$/i;

export const isEnvTemplate = (path: string): boolean => /^\.?env(?:\.[\w-]+)*\.(?:example|sample|template|dist)$/.test(basename(path));
export const isOpenApiYaml = (path: string): boolean => OPENAPI_YAML.test(basename(path));

const declares = (file: string, targetUri: string, line: number): CanonicalEdge => ({
  sourceUri: `file://${file}`,
  targetUri,
  kind: "declares",
  line,
  provenance: "cross_boundary_exact",
  confidence: 1,
});

/** Names only, never values. A commented-out entry still documents its variable. */
export function envTemplateEdges(file: string, text: string): CanonicalEdge[] {
  return text.split("\n").flatMap((l, i) => {
    const name = /^\s*(?:#\s*)?(?:export\s+)?([A-Za-z_]\w*)\s*=/.exec(l)?.[1];
    return name === undefined ? [] : [declares(file, `env://${name}`, i + 1)];
  });
}

const METHOD = /^(?:get|put|post|delete|patch|head|options|trace)$/i;

/** One spelling for a path, whatever its parameters are called. */
export const endpointUri = (method: string, path: string): string =>
  `endpoint://${method.toUpperCase()} ${path.replace(/\{[^}]*\}/g, "{}").replace(/(.)\/+$/, "$1")}`;

export interface Endpoint {
  method: string;
  path: string;
  line: number;
}

/** A client may write the path with or without the server's prefix, so both are declared. */
export function endpointEdges(file: string, endpoints: readonly Endpoint[], servers: readonly string[]): CanonicalEdge[] {
  const prefixes = new Set([""]);
  for (const url of servers) {
    const path = url.replace(/^[a-z]+:\/\/[^/]*/i, "").replace(/\/+$/, "");
    if (/^\/[\w./-]+$/.test(path)) prefixes.add(path);
  }
  return endpoints.flatMap((e) => [...prefixes].map((p) => declares(file, endpointUri(e.method, p + e.path), e.line)));
}

/** Endpoints of a block-style YAML document, by indentation. Anything fancier is left out. */
export function readOpenApiYaml(text: string): { endpoints: Endpoint[]; servers: string[] } {
  const endpoints: Endpoint[] = [];
  const servers: string[] = [];
  let section = "";
  let path: { name: string; indent: number; child: number | undefined } | undefined;
  text.split("\n").forEach((raw, i) => {
    if (/^\s*(?:#|$)/.test(raw)) return;
    const indent = raw.length - raw.trimStart().length;
    const key = /^\s*(?:"([^"]+)"|'([^']+)'|([^\s#"'][^:]*(?::[^\s:][^:]*)*))\s*:(?:\s|$)/.exec(raw);
    const name = key?.[1] ?? key?.[2] ?? key?.[3];
    if (indent === 0 && !raw.startsWith("-")) {
      section = name ?? "";
      path = undefined;
      return;
    }
    const url = section === "servers" ? /^\s*(?:-\s*)?url:\s*["']?([^\s"']+)/.exec(raw)?.[1] : undefined;
    if (url !== undefined) servers.push(url);
    if (section !== "paths" || name === undefined) return;
    if (path === undefined || indent <= path.indent) {
      path = name.startsWith("/") ? { name, indent, child: undefined } : undefined;
      return;
    }
    path.child ??= indent;
    if (indent === path.child && METHOD.test(name)) endpoints.push({ method: name, path: path.name, line: i + 1 });
  });
  return { endpoints, servers };
}

export function readOpenApiJson(doc: Record<string, unknown>, text: string): { endpoints: Endpoint[]; servers: string[] } {
  const endpoints: Endpoint[] = [];
  const lines = text.split("\n");
  for (const [path, item] of Object.entries((doc["paths"] ?? {}) as Record<string, unknown>)) {
    if (typeof item !== "object" || item === null) continue;
    const line = lines.findIndex((l) => l.includes(JSON.stringify(path))) + 1;
    for (const method of Object.keys(item)) if (METHOD.test(method)) endpoints.push({ method, path, line: Math.max(1, line) });
  }
  const list = Array.isArray(doc["servers"]) ? (doc["servers"] as Array<{ url?: unknown } | null>) : [];
  return { endpoints, servers: list.flatMap((s) => (typeof s?.url === "string" ? [s.url] : [])) };
}

/** Keys of `config/*.json`, the layout node-config reads. */
export function configKeyEdges(file: string, value: unknown): CanonicalEdge[] {
  const edges: CanonicalEdge[] = [];
  const visit = (node: unknown, prefix: string, depth: number): void => {
    if (typeof node !== "object" || node === null || Array.isArray(node) || depth > 8) return;
    for (const [key, inner] of Object.entries(node)) {
      if (edges.length >= 2000 || !/^[\w-]+$/.test(key)) continue;
      const path = prefix === "" ? key : `${prefix}.${key}`;
      edges.push(declares(file, `config://${path}`, 1));
      visit(inner, path, depth + 1);
    }
  };
  if (/(?:^|\/)config\/[\w.-]+\.json$/.test(file)) visit(value, "", 0);
  return edges;
}
