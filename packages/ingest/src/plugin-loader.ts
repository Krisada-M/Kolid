import { pathToFileURL } from "node:url";
import { resolveSafeRepoModulePath } from "@kolid/kernel";
import type { DomainExtractContext, DomainProvider, ExtractedFileResult } from "@kolid/kernel/graph-types";
import type { LazyDomainRegistry } from "./registry.js";

function domainProvider(value: unknown, id: string): DomainProvider {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Domain plugin "${id}" must export a provider object`);
  }
  const provider = value as Record<string, unknown>;
  if (
    provider["id"] !== id ||
    !Array.isArray(provider["extensions"]) ||
    !provider["extensions"].every((extension: unknown) => typeof extension === "string" && extension.length > 0) ||
    typeof provider["canHandle"] !== "function" ||
    typeof provider["extract"] !== "function" ||
    (provider["fileNames"] !== undefined &&
      (!Array.isArray(provider["fileNames"]) || !provider["fileNames"].every((name: unknown) => typeof name === "string" && name.length > 0))) ||
    (provider["excludedFileNames"] !== undefined &&
      (!Array.isArray(provider["excludedFileNames"]) || !provider["excludedFileNames"].every((name: unknown) => typeof name === "string" && name.length > 0))) ||
    (provider["maxFileBytes"] !== undefined &&
      (typeof provider["maxFileBytes"] !== "number" || !Number.isSafeInteger(provider["maxFileBytes"]) || provider["maxFileBytes"] <= 0))
  ) {
    throw new Error(`Domain plugin "${id}" must export a provider with matching id, string extensions, canHandle, extract, and valid optional fields`);
  }
  return provider as unknown as DomainProvider;
}

const DEFAULT_SECONDS_PER_FILE = 10;
const PROVENANCES = new Set(["scip_exact", "ast_syntax", "cross_boundary_exact", "cross_boundary_inferred", "git_cochange"]);

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Names the first thing the store could not keep, or undefined when all of it fits. */
function misfit(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return "extract must return an object";
  const { nodes, edges, unresolvedRefs } = value as Record<string, unknown>;
  const text = (v: unknown): boolean => typeof v === "string" && v !== "";
  const line = (v: unknown): boolean => v === undefined || v === null || Number.isSafeInteger(v);
  const sure = (r: Record<string, unknown>): boolean => PROVENANCES.has(r["provenance"] as string) && typeof r["confidence"] === "number";
  const rows = (list: unknown, name: string, fits: (row: Record<string, unknown>) => boolean): string | undefined => {
    if (!Array.isArray(list)) return `"${name}" must be an array`;
    const at = list.findIndex((row: unknown) => typeof row !== "object" || row === null || !fits(row as Record<string, unknown>));
    return at < 0 ? undefined : `${name}[${at}] has a missing or invalid field`;
  };
  const members = (value as Record<string, unknown>)["objectMembers"];
  if (members !== undefined && !Array.isArray(members)) return '"objectMembers" must be an array';
  return rows(nodes, "nodes", (n) => text(n["symbolUri"]) && text(n["name"]) && text(n["kind"]) && Number.isSafeInteger(n["startLine"]) && Number.isSafeInteger(n["endLine"]) && sure(n))
    ?? rows(edges, "edges", (e) => text(e["sourceUri"]) && text(e["targetUri"]) && text(e["kind"]) && line(e["line"]) && line(e["col"]) && sure(e))
    ?? rows(unresolvedRefs, "unresolvedRefs", (r) => text(r["sourceUri"]) && text(r["targetName"]) && text(r["nameTail"]) && line(r["line"]) && line(r["col"]));
}

/**
 * A plugin that fails on a file costs that file, reported as failed, and not the whole index.
 * Code that never yields cannot be interrupted from here.
 */
function contained(provider: DomainProvider, seconds: number): DomainProvider {
  const extract = async (ctx: DomainExtractContext): Promise<ExtractedFileResult> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        provider.extract(ctx),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`no answer in ${seconds} s`)), seconds * 1000);
        }),
      ]);
      // Declining a file is an answer.
      if (result === undefined) return result as unknown as ExtractedFileResult;
      const wrong = misfit(result);
      if (wrong !== undefined) throw new Error(wrong);
      return { ...result, relativePath: ctx.relativePath, domainId: provider.id, objectMembers: result.objectMembers ?? [], parseStatus: result.parseStatus ?? "ok" };
    } catch (error) {
      return { relativePath: ctx.relativePath, domainId: provider.id, nodes: [], edges: [], unresolvedRefs: [], objectMembers: [], parseStatus: "failed", parseError: `plugin "${provider.id}": ${messageOf(error)}` };
    } finally {
      clearTimeout(timer);
    }
  };
  const quietly = <T>(run: () => T, otherwise: T): T => {
    try {
      return run();
    } catch {
      return otherwise;
    }
  };
  return {
    id: provider.id,
    extensions: provider.extensions,
    fileNames: provider.fileNames,
    excludedFileNames: provider.excludedFileNames,
    maxFileBytes: provider.maxFileBytes,
    canHandle: (path) => quietly(() => provider.canHandle(path) === true, false),
    extract,
    ...(provider.resolveModule === undefined ? {} : { resolveModule: (ctx) => quietly(() => provider.resolveModule?.(ctx), undefined) }),
  };
}

export async function registerDomainPlugins(
  registry: LazyDomainRegistry,
  repoRoot: string,
  plugins: readonly { id: string; module: string; enabled?: boolean | undefined; timeoutSeconds?: number | undefined }[],
): Promise<void> {
  const selected = plugins.filter((plugin) => plugin.enabled !== false);
  const modules = await Promise.all(selected.map(async (plugin) => ({
    id: plugin.id,
    seconds: plugin.timeoutSeconds ?? DEFAULT_SECONDS_PER_FILE,
    modulePath: await resolveSafeRepoModulePath(repoRoot, plugin.module),
  })));
  for (const { id, modulePath, seconds } of modules) {
    // Repository plugin specifiers exist only at runtime, so static imports cannot load them.
    const exports: Record<string, unknown> = await import(pathToFileURL(modulePath).href).catch((error: unknown) => {
      throw new Error(`Domain plugin "${id}" could not be loaded: ${messageOf(error)}`);
    });
    const candidate = exports["default"] ?? exports["provider"] ?? exports["domainProvider"];
    const provider = domainProvider(candidate, id);
    registry.registerEager(contained(provider, seconds));
  }
}
