---
name: kolid
description: Core Kolid MCP & Control Plane guide (TS, Rust, SQL, JSON). Use to inspect cross-boundary impact, search symbols without token bloat, and enforce SARIF 2.1.0 ratchet compliance. Pair with explicit workflow skills (kolid-slice, kolid-build, kolid-review, kolid-qa).
---

# Kolid Control Plane Skill

## 5 Read-Only MCP Tools
- `kolid_explore` (`query` or `filePath`) — Scope-balanced symbol search or File API Skeleton.
- `kolid_impact` (`target`, `maxDepth`) — Reverse blast radius with `provenance`/`confidence` and honest `risk: "UNKNOWN"`.
- `kolid_diff` () — Working-tree delta impact vs. Base Store.
- `kolid_check` () — Architectural cycle detection & SARIF ratchet gate.
- `kolid_status` () — Base vs. Delta counts, tombstones, and failed parses.

## 4-Stage Workflow (Invoke Explicitly per Phase)
1. `kolid-slice` (Matt Pocock) — Grill -> Glossary -> Vertical Tracer Bullets
2. `kolid-build` (pstack) — Investigate -> Red-Green-Refactor TDD -> Real Verification
3. `kolid-review` (Osmani) — 5-Axis Review + Anti-Rationalization Gate
4. `kolid-qa` (gstack) — Real Runtime E2E -> Regression Test + `.kolid/learnings/` Scar

## Hard Rules
- Never bypass `PreToolUse` or `Stop` hook blocks.
- Never edit `.kolid/baseline.sarif` to silence a failing check.
