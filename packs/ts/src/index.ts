export { TsDomainProvider } from "./provider.js";
export {
  clearTsAliasCache,
  loadTsPathAliases,
  resolveTsImportPath,
} from "./tsconfig-paths.js";
export type { TsPathAliases } from "./tsconfig-paths.js";
export {
  clearWorkspaceCache,
  loadWorkspacePackages,
  resolveDistToSourceFile,
  resolveWorkspaceSpecifier,
} from "./workspace-resolver.js";
export type { WorkspacePackageEntry } from "./workspace-resolver.js";
export { extractDeclsWithTreeSitter } from "./wasm-adapter.js";
export type {
  MinimalTreeSitterNode,
  MinimalTreeSitterParser,
  MinimalTreeSitterTree,
  WasmExtractedDecl,
} from "./wasm-adapter.js";
