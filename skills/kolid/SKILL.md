---
name: kolid
description: Core Kolid MCP & Control Plane guide (TS, Rust, SQL, JSON). Use to inspect cross-boundary impact, search symbols without token bloat, and enforce SARIF 2.1.0 ratchet compliance. Pair with explicit workflow skills (kolid-slice, kolid-build, kolid-review, kolid-qa).
---

# Kolid Control Plane Skill

## 5 Read-Only MCP Tools
- `kolid_explore` (`query` or `filePath`) — Name symbols to get source, callers, callees and the call path between them in one call. Other words search; `filePath` returns an outline.
- `kolid_impact` (`target`, `maxDepth`) — Reverse blast radius with `provenance`/`confidence`. Hops marked `name_match` use the name but are not proven callers: read them. `risk: "UNKNOWN"` means many symbols share the name; the note says where to look.
- `kolid_diff` () — Risk of each symbol you edited, and removed tables or columns that code still uses.
- `kolid_check` () — Architectural cycle detection & SARIF ratchet gate.
- `kolid_status` () — Base vs. Delta counts, tombstones, and failed parses.

## 4-Stage Workflow (Invoke Explicitly per Phase)
1. `kolid-slice` (Matt Pocock) — Grill -> Glossary -> Vertical Tracer Bullets
2. `kolid-build` (pstack) — Investigate -> Red-Green-Refactor TDD -> Real Verification
3. `kolid-review` (Osmani) — 5-Axis Review + Anti-Rationalization Gate
4. `kolid-qa` (gstack) — Real Runtime E2E -> Regression Test + `.kolid/learnings/` Scar

## Before You Say It Is Done
Run `kolid verify` after the last edit. The Stop hook blocks without a passing run of the affected tests when `proof` is set in `kolid.json`.

## Hard Rules
- Never bypass `PreToolUse` or `Stop` hook blocks.
- Never edit `.kolid/baseline.sarif`, or `proof.command` in `kolid.json`, to silence a failing check.
