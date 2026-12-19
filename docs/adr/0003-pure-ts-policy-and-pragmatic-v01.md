# ADR-0003: Pure TS Policy Engine, Compact Text MCP Output & Scope Discipline

- **Status:** Accepted
- **Context:** Overloading v0.1 with OPA Rego Wasm, custom GCF wire encoders, Leiden clustering, and in-toto receipts risks Second-System Effect and delays replacing the 4-tool legacy `graph` script.
- **Decision:**
  1. Implement `PreToolUse` policy checks as a pure TypeScript function with proper shell argv tokenization (`< 5 ms`, fail-closed `exit 2`).
  2. Use compact Plain Text / Markdown Tables + minimal structured payload for the 5 Stateless MCP tools in v0.1; defer custom GCF wire format until A/B tested on Kolid's own eval suite.
  3. Keep the Custom Git Merge Driver pure (`O ∩ A ∩ B` set intersection only, exit 1 on unauthorized additions); verify human waivers in `kolid check` / CI Gate after merge.
- **Consequences:** v0.1 ships in 2–3 weeks with high reliability and low maintenance overhead.
