# Kolid

**Your coding agent can't say "done" while the work is still broken.**

Kolid checks an agent's work when it tries to stop. It blocks when:

- a migration drops or renames a table or column that TypeScript, Go, Rust or SQL query files still use
- the tests that reach the change have not passed on this exact code
- new code goes against a rule you accepted for this repository

It is deterministic and runs on your machine: no model, no account, no telemetry.

[ภาษาไทย](README.th.md) · [Roadmap](docs/tickets/v0.2-gate.md)

```text
[kolid-stop] BLOCKED: 3 new SARIF violation(s) detected.
  - go/store.go:5 Total still uses invoices.amount, removed at migrations/002_drop.sql:1
  - rust/src/lib.rs:3 mark_paid still uses invoices.amount, removed at migrations/002_drop.sql:1
  - src/invoices.ts:1 list still uses invoices.amount, removed at migrations/002_drop.sql:1
```

## Quick start

Needs Node.js 22.5 or newer.

```bash
npm install -g @krisada-m/kolid

cd your-project
kolid init                       # writes kolid.json
kolid setup claude --project     # or codex, cursor: MCP, skills and the Stop hook
kolid index
```

Codex asks you to trust new hooks: open `/hooks` once. For `omp` and `agy`, use `kolid setup omp|agy`.

Upgrading? Run `kolid index` once. `kolid status` tells you when an index is outdated.

## The three gates

### Contracts

On by default in new configs (`"contracts": true`). Kolid replays your `.sql` migrations and resolves each query to the columns it uses. It reports only what the current work changed.

When it cannot be sure, it warns in `kolid diff` and does not block: `SELECT *`, an unqualified column in a join, or a table that another database also defines.

It reads SQL text. Queries built by an ORM such as Prisma, Diesel or Drizzle are not seen.

### Proof of done

```json
{ "proof": { "command": "pnpm vitest run {files}" } }
```

```bash
kolid affected     # test files that reach the current change
kolid verify       # runs them and records the result for this exact code
```

The Stop hook only compares the record with your code; it never runs a command from the repository. Any later edit, except to Markdown, makes the record stale. `{dirs}` passes directories instead, for `go test {dirs}`.

### Rules from your own code

```bash
kolid style learn
```

```text
file-naming
  file names use kebab-case: 1265 follow, 0 do not
imports:packages/common->packages/core
  packages/common does not import from packages/core: 228 follow, 0 do not
```

Nothing changes until you accept a rule with `--accept <id>`. Existing exceptions stay; only new ones block. `kolid style init` adds a preset that follows your naming, and you can limit function length, nesting and parameters in `style.constraints`.

## Code graph

```bash
kolid impact Server.addRoute     # who is affected, with file and confidence
kolid diff                       # impact of the current work
```

The MCP server (`kolid mcp`) has five read-only tools. `kolid_explore` returns the source, callers, callees and call path of the symbols you name.

| Language | Symbols and calls | SQL in code |
| :-- | :-- | :-- |
| TypeScript, JavaScript | functions, methods, JSX, inheritance, callbacks | yes |
| Go | declarations | yes |
| Rust | declarations | yes |
| SQL | tables, columns, policies, named queries | yes |
| JSON | keys | - |

## GitHub Action

For agents without hooks, and for pull requests from people:

```yaml
- uses: actions/checkout@v4
  with:
    fetch-depth: 0
- uses: Krisada-M/Kolid@main
```

## How well it works

- **Contracts:** across 257 merged commits from 10 open-source projects, 1 was blocked by mistake (0.4%). Applying only the migrations of those commits flagged 975 uses, all in files the real commit also changed. [Method and limits](evals/contracts/README.md)
- **Callers named correctly, against the TypeScript compiler:** 100% of functions and 96.5% of methods in NestJS; 99.9% and 91.2% in Vue. CI fails if these drop. [Script](evals/callgraph/run.mjs)
- **Not measured yet:** how much it reduces broken work by real agents. [The runner is ready](evals/agent/README.md)

## Limits

- The gate is a guardrail, not a sandbox. After `hooks.stopMaxRetries` blocks (2 by default) the agent may stop.
- An agent that sets out to forge the test record can do it. `kolid verify` in CI is the check that counts.
- Affected tests are chosen by file, so a change to a widely imported file selects many of them.
- `kolid verify` runs `proof.command` from `kolid.json`. Use it in repositories you trust, like any test script.

## Development

```bash
pnpm install
pnpm typecheck && pnpm test && pnpm test:invariants
```

See [AGENTS.md](AGENTS.md), the [specification](docs/SPEC.md) and the [decisions](docs/adr).

## License

[MIT](LICENSE)
