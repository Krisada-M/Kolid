export { TsDomainProvider } from "./provider.js";
export { loadTsPathAliases, resolveTsImportPath } from "./tsconfig-paths.js";
export type { TsPathAliases } from "./tsconfig-paths.js";
export { extractDeclsWithTreeSitter } from "./wasm-adapter.js";
export type {
  MinimalTreeSitterNode,
  MinimalTreeSitterParser,
  MinimalTreeSitterTree,
  WasmExtractedDecl,
} from "./wasm-adapter.js";
