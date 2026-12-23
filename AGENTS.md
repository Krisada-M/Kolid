# Kolid — Agent Operating Map

Monorepo for Kolid (Clean-Room Polyglot Code Graph & Deterministic Control Plane on Node 22.5+ / `node:sqlite`).

## Commands (Single Source of Truth)
- Install: `pnpm install`
- Typecheck: `pnpm typecheck`
- Unit & Integration Tests: `pnpm test`
- Boundary & Invariant Gates: `pnpm test:invariants`
- SARIF Ratchet Check: `pnpm kolid check --ratchet`

## Architecture Boundaries (Non-Negotiable)
1. **Language-Agnostic Kernel:** `packages/kernel`, `store`, `analyze`, `sarif` MUST NOT reference `typescript`, `rust`, `sql`, `json`, or language ASTs directly. Use `DomainProvider`.
2. **Lazy-Engine Boundary:** Read paths (`cli/hook`, `cli/status`, `store`) MUST NOT import `packages/ingest` or WASM modules (`PreToolUse` budget < 40ms).
3. **Zero Native Addons / No Bundled Compilers:** Use `node:sqlite`; `packs/syntax` parses TypeScript, Python, Go and Rust with tree-sitter WASM, one grammar per language on demand; SQL and JSON use hand-written TypeScript. A new parser must be WASM (never a native addon) and call `tree.delete()` in `finally`.
4. **SQLite Safety:** Always `BEGIN IMMEDIATE` for writes, `PRAGMA busy_timeout = 5000`, never `immutable=1` on live DBs, auto-fallback off WSL2 `/mnt/*` to `$XDG_CACHE_HOME`.
5. **Honest Uncertainty:** Never strip `provenance` or `confidence` in MCP output. Emit `risk: "UNKNOWN"` when unresolved.
6. **Zero-Destructive Config:** Never fallback `JSON.parse` to `{}` before writing user configs. Abort on parse error or symlink.

## Workflow (pstack Core + Surgical Gates)
- **Investigate (`/how`):** Use `kolid_explore` / `kolid_impact` first; never guess callers via blind grep.
- **Slice & Build (`/swarm` + TDD):** Work in vertical tracer-bullet tickets. Write failing test on the public seam first (Red -> Green -> Refactor). Never assign two worktrees to edit the same core file.
- **Verify Before Stop:** You MUST run `pnpm typecheck && pnpm test && pnpm test:invariants` and observe non-zero passing tests.
- **No Rationalization (Osmani Gate):** Do NOT claim "too simple to test", "pre-existing failure", "should work", or edit `.kolid/baseline.sarif` to make checks pass.
- **Pre-Merge (`/review`):** Run 5-axis review (correctness, readability, architecture, security, performance) after `kolid check --ratchet` is green.
- **Learn (`/reflect`):** Record repeated failure patterns in `.kolid/learnings/` anchored to `symbol_uri`.

## Repo Map
- `docs/SPEC.md` — Final architecture & schema
- `GLOSSARY.md` — Ubiquitous language (Base Store, Delta Overlay, Tombstone, Provenance, Ratchet)
- `docs/adr/` — Minimal ADRs (0001–0003)
- `docs/tickets/` — Vertical tracer-bullet tickets
- `packages/{kernel,store,ingest,analyze,sarif,harness,mcp,cli}`
- `packs/{ts,rust,go,python,sql,json}`; `packs/syntax` holds the shared parser and name resolver
- `evals/` — Salvaged real-bug fixtures + Precision Torture Suite
