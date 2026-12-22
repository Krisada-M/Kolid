# ADR-0004: Gate on Evidence, Not on Claims

- **Status:** Accepted
- **Context:** Call graphs are converging: following calls six levels deep, Kolid finds every affected symbol 74% of the time on NestJS and the closest alternative 69%. Agents also skip advice they are given. What no compared tool did was refuse unfinished work.
- **Decision:**
  1. The Stop hook is the product surface. `kolid init` registers it.
  2. The hook runs no command from the repository. `kolid verify` runs tests when someone asks, and the hook compares its record with a fingerprint of the code.
  3. A contract is anything code relies on by name that no compiler checks. Packs describe it with `defines` and `removes` edges in an ordered history; the kernel knows nothing about SQL.
  4. Only certain findings block. Doubt becomes a warning.
  5. Learned rules are proposals. A person accepts each one.
  6. The parser stays out of the hook process. Graph findings come from a subprocess.
- **Consequences:** The hook takes about 0.3 s on NestJS (2,600 files). Queries built by an ORM are not covered. A determined agent can forge the record, so CI runs `kolid verify` itself.
