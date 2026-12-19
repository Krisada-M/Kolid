# ADR-0001: `node:sqlite` Base Store + Per-Worktree Delta Overlay & TS BFS

- **Status:** Accepted
- **Context:** Multi-branch development and parallel AI worktrees (`/swarm`) break single-DB architectures via write lock contention, multi-GB duplication per worktree, and stale ghost nodes on `git switch`. Meanwhile, Cross-DB Recursive CTEs with `NOT IN (tombstones)` degrade SQLite query plans.
- **Decision:**
  1. Use Node.js 22.5+ built-in `node:sqlite` (zero native C++ builds) with a compatibility wrapper supporting `Database ?? DatabaseSync` across Node 22.5–26+.
  2. Store shared read-only `base-<sha>.db` (LRU 2–3 commits, opened with `?mode=ro`, NEVER `immutable=1`) and per-worktree WAL `delta.db` (always `BEGIN IMMEDIATE`, `busy_timeout=5000`).
  3. Auto-fallback cache directory from `<git-common-dir>/kolid/` to `$XDG_CACHE_HOME/kolid/<repo-hash>/` when repo resides on WSL2 `/mnt/*` (9P/DrvFs) or network mounts.
  4. Implement Bounded Reverse BFS in TypeScript using an in-memory `Set<string>` of tombstones and per-hop prepared statements instead of Cross-DB Recursive CTEs.
- **Consequences:** Sub-50ms warm impact queries, safe concurrent worktrees, and zero file-handle locks on `git worktree remove`.
