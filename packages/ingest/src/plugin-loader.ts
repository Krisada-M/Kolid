import { pathToFileURL } from "node:url";
import { resolveSafeRepoModulePath } from "@kolid/kernel";
import type { DomainProvider } from "@kolid/kernel/graph-types";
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

export async function registerDomainPlugins(
  registry: LazyDomainRegistry,
  repoRoot: string,
  plugins: readonly { id: string; module: string; enabled?: boolean | undefined }[],
): Promise<void> {
  const selected = plugins.filter((plugin) => plugin.enabled !== false);
  const modules = await Promise.all(selected.map(async (plugin) => ({
    id: plugin.id,
    modulePath: await resolveSafeRepoModulePath(repoRoot, plugin.module),
  })));
  for (const { id, modulePath } of modules) {
    // Repository plugin specifiers exist only at runtime, so static imports cannot load them.
    const exports: Record<string, unknown> = await import(pathToFileURL(modulePath).href);
    const candidate = exports["default"] ?? exports["provider"] ?? exports["domainProvider"];
    const provider = domainProvider(candidate, id);
    registry.registerEager(provider);
  }
}
