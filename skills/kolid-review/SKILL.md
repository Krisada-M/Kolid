---
name: kolid-review
description: Run Osmani 5-axis code review (Correctness, Readability, Architecture, Security, Performance) with an Anti-Rationalization Gate backed by Kolid deterministic checks. Invoke before merge or commit. Do NOT trigger during initial slicing or active TDD coding.
---

# Kolid Review (Osmani 5-Axis + Anti-Rationalization)

## Step 1 — Mechanical Gate First
Run `kolid_diff` and `kolid_check` (plus `pnpm typecheck && pnpm test && pnpm test:invariants`). Let Kolid handle lint, SARIF ratchet, and import cycles so review focuses on logic and design.
If present, read `.kolid/style.md` and run `kolid style check --ratchet`. Enforce its Review & Authoring Guidelines (function length, nesting, params, Result pattern) yourself; SARIF does not check them.

## Step 2 — 5-Axis Review
Audit the diff across all 5 axes:
1. **Correctness:** Edge cases, null/undefined handling, async cleanup, error propagation, `risk: "UNKNOWN"` callers.
2. **Readability:** Clear naming matching `GLOSSARY.md`, low nesting, no dead code or misleading comments.
3. **Architecture:** Respects microkernel boundaries (no language names in core packages, lazy dynamic imports on hot paths).
4. **Security:** Path traversal, symlink guards, fail-closed parsing, no shell injection or secret exposure.
5. **Performance:** No N+1 queries, bounded traversals, `PreToolUse` hook latency `< 40 ms`.

## Step 3 — Anti-Rationalization Gate
REJECT any excuse such as *"too simple to test"*, *"pre-existing failure"*, *"should work"*, or *"will fix later"*.

## Output Format
1. **P0 Blocker** (must fix before merge)
2. **P1 Warning** (should fix or explicitly defer)
3. **Verified Pass** (with real command evidence)
4. **Verdict:** `GO` or `NO-GO`
