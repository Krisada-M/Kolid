---
name: kolid
description: Deterministic Polyglot Code Graph & Engineering Control Plane for TS, Rust, SQL, and JSON. Use before editing code to inspect cross-boundary impact, search symbols without token bloat, and verify SARIF 2.1.0 ratchet compliance.
---

# Kolid Agent Skill

## When to Use Kolid (Instead of Blind Grep)
1. **Before investigating a bug or feature (`/how`):** Call `kolid_explore` to locate symbols with monorepo scope-balanced ranking or fetch a File API Skeleton without reading full file bodies.
2. **Before refactoring or touching SQL/API contracts:** Call `kolid_impact` on the target symbol or `sql://table/<name>` URI. Respect `provenance` and treat `risk: "UNKNOWN"` as requiring manual verification.
3. **Before finishing a task or opening a PR:** Call `kolid_diff` and `kolid_check`. Fix every `"new"` violation; **never** edit `.kolid/baseline.sarif` to silence a gate.
4. **If results look empty or suspicious:** Call `kolid_status` to check `failedFiles` and delta tombstone state.

## 5 Read-Only MCP Tools
- `kolid_explore` (`query` or `filePath`)
- `kolid_impact` (`target`, `maxDepth`)
- `kolid_diff` ()
- `kolid_check` ()
- `kolid_status` ()

## Hard Rules
- Never bypass `PreToolUse` or `Stop` hook blocks.
- When repeating a mistake on a specific symbol, record a Synthetic Scar (`Wound / Trap / Reflex`) in `.kolid/learnings/` with `touches: <symbol_uri>`.
