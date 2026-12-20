---
name: kolid-qa
description: Execute gstack-style real runtime QA verification (run actual CLI, HTTP/MCP, or UI flows like a real user, capture evidence, fix-and-reverify, and lock in permanent regression tests + Synthetic Scars). Invoke after code review passes. Do NOT trigger during planning or initial coding.
---

# Kolid QA (gstack Runtime Verification)

## Protocol
1. **Exercise the Real Runtime (Not Just Unit Tests):**
   - Run the built artifact as a real user would (e.g., spawn the CLI binary, send live JSON-RPC to `kolid mcp` / `--http`, hit real HTTP endpoints, or drive the real UI).
   - Never rely on mocked unit tests alone to declare a feature working.
2. **Capture Concrete Evidence:**
   - Record exact commands, exit codes, stdout/stderr, latency numbers, and edge-case responses.
3. **Fix-and-Reverify Loop:**
   - For every bug caught in runtime QA: reproduce it -> fix root cause -> re-run the exact runtime check to prove it is gone.
4. **Mandatory Regression Test + Synthetic Scar:**
   - Every real bug caught by QA MUST produce a permanent automated regression test (e.g., subprocess or E2E test) so it can never recur.
   - If the bug was a non-obvious trap, record a Synthetic Scar (`touches:`, `Wound:`, `Trap:`, `Reflex:`) in `.kolid/learnings/<slug>.md`.

## Output Format
- **Flows Exercised** (command + observed output)
- **Bugs Caught & Fixed** (with linked regression test file)
- **Final QA Verdict:** `PASS` or `FAIL`
