# ADR-0006: A Gate That Fails Loudly, and Tests That Are Tested

- **Status:** Accepted
- **Context:** Agents run Kolid unattended. The MCP server exited when the repository had no index or one message was malformed, which cost the agent its tools for the session. A damaged index could not even be replaced by `kolid index`. A checker plugin that called `process.exit(0)` made the gate pass, and one that hung stopped the agent for good. Separately, a passing test run proves little when an agent can weaken the tests.
- **Decision:**
  1. The index is a cache. Any command that finds it missing, damaged or outdated builds it again.
  2. The MCP server starts whatever state the index is in, and answers every message it cannot read with an error.
  3. A checker plugin runs in a process of its own with a time limit. No answer is a failure, never a pass. A domain plugin stays in the process, because it is called for every file, and a failure costs that file.
  4. Weakened standards are found by comparing the text before and after, over all changed files together so that moved code does not count. They warn by default. In 105 merged commits of coder and documenso, 9 were flagged, mostly for tests skipped on purpose.
  5. `kolid verify --probe` works on a copy with linked packages, never in place. A file is judged only if its tests fail when it cannot be parsed. That catches tests that run built output, or a package linked back to the original.
  6. A task scope is a file that the write guard protects. An agent may set it and only a person may widen or clear it.
- **Consequences:** Probing costs one test run per mistake and stops at a time limit. A domain plugin that loops without yielding still hangs indexing. The scope is a guardrail: an agent without the write guard can edit the file.
