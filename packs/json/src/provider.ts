import { basename } from "node:path";
import type {
  CanonicalEdge,
  CanonicalNode,
  DomainExtractContext,
  DomainProvider,
  ExtractedFileResult,
  ObjectMemberInput,
} from "@kolid/kernel/graph-types";
import {
  configKeyEdges,
  endpointEdges,
  ENV_TEMPLATES,
  envTemplateEdges,
  isEnvTemplate,
  isOpenApiYaml,
  readOpenApiJson,
  readOpenApiYaml,
} from "./settings.js";

/** Generated lockfiles: skipped by the provider and reported as non-code by coverage. */
export const EXCLUDED_LOCKFILES = [
  "package-lock.json",
  "npm-shrinkwrap.json",
  "composer.lock",
  "yarn.lock",
] as const;
const IGNORED_LOCKFILES = new Set<string>(EXCLUDED_LOCKFILES);

function flattenMembers(
  value: unknown,
  prefix: string,
  out: ObjectMemberInput[],
  maxDepth = 5,
): void {
  if (maxDepth <= 0 || out.length >= 2000) return;
  if (value === null || typeof value !== "object") {
    const preview = String(value).slice(0, 120);
    out.push({ keyPath: prefix, valuePreview: preview });
    return;
  }
  if (Array.isArray(value)) {
    out.push({ keyPath: prefix, valuePreview: `[array:${value.length}]` });
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const nextKey = prefix.length > 0 ? `${prefix}.${k}` : k;
    flattenMembers(v, nextKey, out, maxDepth - 1);
  }
}

export class JsonDomainProvider implements DomainProvider {
  readonly id = "json";
  readonly extensions = [".json"] as const;
  readonly fileNames = ENV_TEMPLATES;
  readonly excludedFileNames = EXCLUDED_LOCKFILES;
  readonly maxFileBytes: number;

  constructor(maxFileBytes = 512 * 1024) {
    this.maxFileBytes = maxFileBytes;
  }

  canHandle(relativePath: string): boolean {
    if (isEnvTemplate(relativePath) || isOpenApiYaml(relativePath)) return true;
    if (!relativePath.endsWith(".json")) return false;
    return !IGNORED_LOCKFILES.has(basename(relativePath));
  }

  extract(ctx: DomainExtractContext): ExtractedFileResult {
    if (ctx.sizeBytes > this.maxFileBytes) {
      return {
        relativePath: ctx.relativePath,
        domainId: this.id,
        parseStatus: "ok",
        nodes: [],
        edges: [],
        unresolvedRefs: [],
        objectMembers: [],
      };
    }

    const text = ctx.sourceText.replaceAll("\r\n", "\n");
    if (!ctx.relativePath.endsWith(".json")) {
      const yaml = isEnvTemplate(ctx.relativePath) ? undefined : readOpenApiYaml(text);
      return {
        relativePath: ctx.relativePath,
        domainId: this.id,
        parseStatus: "ok",
        nodes: [],
        edges: yaml === undefined ? envTemplateEdges(ctx.relativePath, text) : endpointEdges(ctx.relativePath, yaml.endpoints, yaml.servers),
        unresolvedRefs: [],
        objectMembers: [],
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(ctx.sourceText);
    } catch (err) {
      return {
        relativePath: ctx.relativePath,
        domainId: this.id,
        parseStatus: "failed",
        parseError: err instanceof Error ? err.message : String(err),
        nodes: [],
        edges: [],
        unresolvedRefs: [],
        objectMembers: [],
      };
    }

    const nodes: CanonicalNode[] = [];
    const edges: CanonicalEdge[] = [];
    const objectMembers: ObjectMemberInput[] = [];
    flattenMembers(parsed, "", objectMembers);

    if (typeof parsed === "object" && parsed !== null) {
      const obj = parsed as Record<string, unknown>;

      edges.push(...configKeyEdges(ctx.relativePath, parsed));

      // OpenAPI JSON contract extraction
      if (typeof obj["openapi"] === "string" && typeof obj["paths"] === "object" && obj["paths"] !== null) {
        const { endpoints, servers } = readOpenApiJson(obj, text);
        edges.push(...endpointEdges(ctx.relativePath, endpoints, servers));
        for (const [routePath, methods] of Object.entries(obj["paths"] as Record<string, unknown>)) {
          if (typeof methods === "object" && methods !== null) {
            for (const method of Object.keys(methods as Record<string, unknown>)) {
              const uri = `openapi://${method.toUpperCase()}${routePath}`;
              nodes.push({
                symbolUri: uri,
                name: `${method.toUpperCase()} ${routePath}`,
                kind: "openapi_endpoint",
                startLine: 1,
                endLine: 1,
                provenance: "cross_boundary_exact",
                confidence: 1.0,
              });
            }
          }
        }
      }

      // package.json manifest node
      if (basename(ctx.relativePath) === "package.json" && typeof obj["name"] === "string") {
        const pkgUri = `pkg://${obj["name"]}`;
        nodes.push({
          symbolUri: pkgUri,
          name: obj["name"],
          kind: "workspace_package",
          startLine: 1,
          endLine: 1,
          provenance: "ast_syntax",
          confidence: 1.0,
        });
        const deps = {
          ...(typeof obj["dependencies"] === "object" && obj["dependencies"] !== null
            ? (obj["dependencies"] as Record<string, unknown>)
            : {}),
        };
        for (const depName of Object.keys(deps)) {
          edges.push({
            sourceUri: pkgUri,
            targetUri: `pkg://${depName}`,
            kind: "depends_on",
            provenance: "ast_syntax",
            confidence: 1.0,
          });
        }
      }
    }

    return {
      relativePath: ctx.relativePath,
      domainId: this.id,
      parseStatus: "ok",
      nodes,
      edges,
      unresolvedRefs: [],
      objectMembers,
    };
  }
}
