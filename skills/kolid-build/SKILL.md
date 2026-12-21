---
name: kolid-build
description: Investigate and implement tickets using pstack discipline (trace real code paths via Kolid MCP, Red-Green-Refactor TDD, disjoint worktrees, real verification output). Invoke during active implementation. Do NOT trigger for feature slicing, final PR review, or standalone QA.
---

# Kolid Build (pstack Method)

## Protocol
1. **Investigate Before Editing (`/how`):**
   - Use `kolid_explore` (symbols / File API Skeleton) and `kolid_impact` (callers / SQL tables) instead of blind `grep`.
   - Check `.kolid/learnings/` for any Synthetic Scars touching your target symbols.
   - If present, read `.kolid/style.md` before editing.
2. **TDD Loop (Red -> Green -> Refactor):**
   - Write a failing test on the public seam first and **run it to observe RED** (verify it fails for the right reason, not a missing import).
   - Write the minimal implementation to turn it GREEN without relaxing `tsconfig` strict flags or using `as any`.
   - Refactor while keeping tests green.
3. **Parallel Worktrees (`/swarm`):**
   - Only parallelize tickets with zero overlapping owned files.
   - Never bypass `PreToolUse` or `Stop` hooks, and never edit `.kolid/baseline.sarif` to silence errors.
4. **Verify With Real Output:**
   - Run `pnpm typecheck && pnpm test && pnpm test:invariants` and report exact pass/fail counts.
   - When style is configured, run `kolid style check --ratchet`.
