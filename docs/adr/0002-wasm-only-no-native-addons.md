# ADR-0002: WASM-Only Local Ingestion & No Bundled Compilers

- **Status:** Accepted
- **Context:** Bundling a patched TypeScript compiler (`typescript-5.9.3-ksd.1.cjs.gz`) created perpetual fork maintenance, while native Tree-sitter / Graph DB addons fail across OS/Node versions and require `g++`/`python3`.
- **Decision:**
  1. Never bundle language compilers into Kolid.
  2. Use lazy-loaded WebAssembly parsers (`web-tree-sitter` for TS/Rust, `@pgsql/parser` for Postgres SQL) and native `JSON.parse` for v0.1 fast local indexing (`< 10s`).
  3. Always call `tree.delete()` in `finally` blocks to eliminate WASM memory leaks.
  4. Treat compiler-grade SCIP indexers (`scip-typescript`, `rust-analyzer scip`) as optional async/CI subprocess upgrades in v0.2 with strict timeouts and graceful degradation.
- **Consequences:** Single lightweight npm package (`< 15 MB`), instant `kolid init`, and zero native build failures across Linux/macOS/WSL2.
