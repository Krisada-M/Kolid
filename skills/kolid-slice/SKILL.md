---
name: kolid-slice
description: Slice ambiguous features into Matt Pocock-style vertical tracer-bullet tickets with glossary terms, TDD seams, and Kolid impact boundaries. Invoke explicitly during planning. Do NOT trigger for direct coding, code review, or runtime QA.
---

# Kolid Slice (Matt Pocock Method)

## Protocol
1. **Grill Ambiguities First:** Identify hidden decisions, edge cases, and non-goals before writing a single ticket. Ask concise clarifying questions only when requirements are genuinely underspecified.
2. **Lock Ubiquitous Language:** Update `GLOSSARY.md` if the feature introduces new domain nouns or state transitions.
3. **Map Blast Radius Before Splitting:** Call `kolid_explore` and `kolid_impact` on candidate symbols/tables to see real cross-package and SQL dependencies.
4. **Cut Vertical Tracer Bullets:**
   - Every ticket MUST cross the real public seam end-to-end (no horizontal "build all DB tables first" tickets).
   - State `Blocked by` explicitly.
   - Define the exact failing test (Red) to write first for each ticket.
   - Ensure parallel tickets have **disjoint file ownership** (never assign two `/swarm` worktrees to edit the same core file).

## Output Format
- **Decisions & Non-Goals** (bullet list)
- **Tickets** (`#1`, `#2`, ...) each with: *Goal*, *Public Seam / First Failing Test*, *Owned Files*, *Blocked by*, and *Acceptance Gate*.
