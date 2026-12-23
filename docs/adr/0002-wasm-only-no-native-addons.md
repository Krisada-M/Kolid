# ADR-0002: No Native Addons, No Bundled Compilers (WASM for Any Future Parser)

- **Status:** Accepted
- **Context:** Bundling a patched TypeScript compiler (`typescript-5.9.3-ksd.1.cjs.gz`) created perpetual fork maintenance, while native Tree-sitter / Graph DB addons fail across OS/Node versions and require `g++`/`python3`.
- **Decision:**
  1. Never bundle language compilers into Kolid.
  2. v0.1 ships no parser dependency: packs extract with hand-written TypeScript (labelled by provenance and confidence) and native `JSON.parse`. An earlier, never-wired `web-tree-sitter` adapter was removed.
  3. A real parser, if added, must be lazy-loaded WebAssembly, and every tree must be freed with `tree.delete()` in `finally`.
  4. Treat compiler-grade SCIP indexers (`scip-typescript`, `rust-analyzer scip`) as optional async/CI subprocess upgrades in v0.2 with strict timeouts and graceful degradation.
- **Consequences:** Single lightweight npm package (`< 15 MB`), instant `kolid init`, and zero native build failures across Linux/macOS/WSL2.
- **Update (2026-12-23):** `packs/ts` now uses the parser that point 3 allows.
  - `web-tree-sitter` and `tree-sitter-typescript` are devDependencies. `build:npm` copies three `.wasm` files (3 MB, about 0.5 MB packed) to `dist/npm/wasm`, so the package still installs no dependencies and runs no native build.
  - The grammar loads on the first TypeScript file. `hook` and `status` never load it.
  - Syntax nodes are copied to plain objects and the tree is deleted in `finally`, so no WASM memory outlives a parse.
  - Method calls link only when imports, written types and simple initialisers identify the receiver. Unknown receivers produce no edge: there is no matching by name alone.
  - When a changed file gains or loses symbols, its importers are parsed again into the overlay, up to 500 files.
- **Update (v0.3):** Python, Go and Rust use tree-sitter too, through `packs/syntax`. Each grammar loads on the first file of its language. The npm package is 0.8 MB packed, 5.6 MB unpacked.
