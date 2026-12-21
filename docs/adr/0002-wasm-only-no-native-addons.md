# ADR-0002: No Native Addons, No Bundled Compilers (WASM for Any Future Parser)

- **Status:** Accepted
- **Context:** Bundling a patched TypeScript compiler (`typescript-5.9.3-ksd.1.cjs.gz`) created perpetual fork maintenance, while native Tree-sitter / Graph DB addons fail across OS/Node versions and require `g++`/`python3`.
- **Decision:**
  1. Never bundle language compilers into Kolid.
  2. v0.1 ships no parser dependency: packs extract with hand-written TypeScript (labelled by provenance and confidence) and native `JSON.parse`. An earlier, never-wired `web-tree-sitter` adapter was removed.
  3. A real parser, if added, must be lazy-loaded WebAssembly, and every tree must be freed with `tree.delete()` in `finally`.
  4. Treat compiler-grade SCIP indexers (`scip-typescript`, `rust-analyzer scip`) as optional async/CI subprocess upgrades in v0.2 with strict timeouts and graceful degradation.
- **Consequences:** Single lightweight npm package (`< 15 MB`), instant `kolid init`, and zero native build failures across Linux/macOS/WSL2.
