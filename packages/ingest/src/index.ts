export { LazyDomainRegistry } from "./registry.js";
export type { LazyProviderRegistration } from "./registry.js";
export { registerDomainPlugins } from "./plugin-loader.js";

export { withWasmTree } from "./wasm-guard.js";
export type { DisposableWasmTree } from "./wasm-guard.js";

export {
  extractFromScipDocument,
  normalizeScipRange,
  normalizeScipSymbolUri,
  runScipIndexerSubprocess,
} from "./scip-importer.js";
export type {
  NormalizedRange,
  RunScipIndexerOptions,
  ScipDocument,
  ScipIndexPayload,
  ScipOccurrence,
  ScipSymbolInfo,
} from "./scip-importer.js";
