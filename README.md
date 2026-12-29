# Kolid

**Your coding agent can't say "done" while the work is still broken.**

Kolid checks an agent's work when it tries to stop. It blocks when:

- a migration drops or renames a table or column that TypeScript, Go, Rust, Python, SQL query files or an ORM schema still use
- the tests that reach the change have not passed on this exact code
- new code goes against a rule you accepted for this repository

It is deterministic and runs on your machine: no model, no account, no telemetry.

[ภาษาไทย](README.th.md) · [Roadmap](docs/tickets/v0.3.md)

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
kolid setup
```

`kolid setup` finds the default branch, the test command and the agents (Claude Code, Codex, Cursor) of the repository, writes `kolid.json`, installs MCP, skills and the Stop hook, and ends with `kolid doctor`. It runs one of your test files to see that the command works, and leaves proof of done off if it does not. An existing `kolid.json` stays as it is. `--dry-run` shows the plan and changes nothing.

To add one agent by name, use `kolid setup claude --project` (or `codex`, `cursor`). Codex asks you to trust new hooks: open `/hooks` once. For Omp, use `kolid setup omp`.

Upgrading? Run `kolid index` once. `kolid status` tells you when an index is outdated.

### Google Antigravity (`agy`)

Install the five skills and MCP tools once for your user:

```bash
kolid setup agy
```

For automatic checks, use Antigravity CLI 1.5.22 or App 2.38.0 or newer. Install the optional native plugin from a Kolid checkout:

```bash
agy plugin validate --strict ./integrations/agy
agy plugin install ./integrations/agy
```

Open `/hooks` in a new `agy` session. The plugin checks the current Git workspace only, and only if it has a regular `kolid.json` at its root. If `style` is configured, it reports findings on the edited file without changing the baseline unless the global style mode in `$XDG_CONFIG_HOME/kolid/style.json` (or `~/.config/kolid/style.json`) is set to `warn` or `off`. The Stop hook asks the agent to continue at most once if the ratchet or configured proof check fails. It does not run repository-supplied checkers.

For an optional CLI footer, enter this in `agy`:

```text
/statusline node "$HOME/.gemini/config/plugins/kolid-workspace/scripts/adapter.mjs" status
```

This sets a custom status line. Keep an existing custom command unless you intend to replace it. To keep the built-in line too, set `"stack_with_default": true` in the `statusLine` block of `~/.gemini/antigravity-cli/settings.json`.

Run `kolid init` and `kolid index` in each project as needed. Run `kolid style init` if you want style checks. For project-only Skills and MCP, use `kolid setup agy --project` instead of the global setup.

## The three gates

### Contracts

On by default in new configs (`"contracts": true`). Kolid replays your `.sql` migrations and resolves each query to the columns it uses. It reports only what the current work changed.

| Contract | Declared in | Used by | Result |
| :-- | :-- | :-- | :-- |
| Tables, columns | `.sql` migrations | SQL in code; Prisma, Drizzle, Diesel and SQLAlchemy schemas | blocks |
| Environment variables | `.env.example`, `.sample`, `.template` | code that breaks without the variable | blocks |
| Environment variables | the same | reads with a default or a check | warns |
| HTTP endpoints | OpenAPI JSON or YAML | `fetch`, axios and openapi-fetch calls with a literal path | warns |
| Config keys | `config/*.json` | `config.get("a.b")` | warns |

When it cannot be sure, it warns in `kolid diff` and does not block: `SELECT *`, an unqualified column in a join, or a table that another database also defines.

ORM query calls such as `prisma.user.findMany()` are left to the compiler; Kolid checks the schema they come from. Migrations written in Python (Alembic, Django) are not read. `.env` files are never read, and of a template only the names.

### Proof of done

```json
{ "proof": { "command": "pnpm vitest run {files}" } }
```

```bash
kolid affected     # test files that can run the functions you edited
kolid verify       # runs every test that reaches the edited files and records the result
```

`kolid affected` is the short list for quick runs while you edit. It misses 0.1% to 0.9% of the tests that really run the edited function, so `kolid verify` also runs the tests that only load an edited file. To record evidence from the short list, set `"selection": "symbol"` in `proof`. `kolid affected --by-file` prints the long one.

The Stop hook only compares the record with your code; it never runs a command from the repository. Any later edit, except to Markdown, makes the record stale. `{dirs}` passes directories instead, for `go test {dirs}`.

Passing tests may still check nothing. `kolid verify --probe` puts small mistakes into a copy of your change, one at a time, and lists those that no test noticed:

```text
[kolid probe] 12 tried, 11 noticed, 1 not.
  src/utils/ipaddr.ts:180 "true" changed to "false", and every test still passed
```

It never touches your files. Some mistakes change nothing that matters, so this is a hint and does not block. `"probes": 10` in `proof` does it on every `kolid verify`, for up to `probeSeconds` (120).

### Standards that only go down

`kolid check` and the Stop hook point out changes that make checks easier to pass: a test skipped or removed, fewer assertions, `@ts-ignore` and its like without a reason, an empty `catch`. Moved code does not count. `"standards": "block"` blocks them, `"off"` turns this off.

### Settings that only get stricter

`kolid check`, `kolid verify` and the Stop hook fail when there is nothing to compare with: `baseRef` does not exist, or the clone is shallow. The message says how to repair it.

A change cannot switch off its own gate. Kolid compares `kolid.json` with the base branch and blocks when it asks for less: `proof` or `contracts` removed, a limit raised, a rule or protected path dropped, `baseRef` moved, or the file deleted. New entries in the baseline count too, so a person approves once when a new rule meets old debt.

```bash
kolid settings            # what is weaker than on the base branch
kolid settings approve    # a person accepts exactly these changes, on this machine
```

The write guard keeps an agent from approving. In CI, set `allow-settings-change` on the Action, for example from a label. Adding Kolid to a repository needs no approval.

### Task scope

```bash
kolid scope set src/ui      # this task may change src/ui, and tests
```

Until `kolid scope clear`, the Stop hook blocks changes anywhere else, committed or not. With the write guard installed (`kolid setup claude`), an agent can set a scope but not widen or clear it.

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

## When something does not work

```bash
kolid doctor
```

It checks what an agent depends on: `kolid` on PATH, the MCP server, hooks, `kolid.json`, plugins and the index, and says how to fix what is wrong. `KOLID_DEBUG=1` adds stack traces to errors.

A missing, outdated or damaged index is built again by itself. A checker plugin runs in its own process and has 60 seconds (`timeoutSeconds`); one that fails blocks with its reason. A domain plugin that fails on a file costs only that file.

### Progress animation

`KOLID_ACCENT` sets its color: `gold` (default), `cyan`, `emerald`, `violet`, `crimson`, or `mono` for none. It turns emerald while the index is saved.

```bash
export KOLID_ACCENT=violet
```

It becomes a plain one-line bar with `NO_COLOR=1` or in a terminal narrower than 72 columns. Nothing is drawn with `--no-progress`, with `CI=true`, or when stderr is not a terminal, as when an agent runs Kolid.

## Code graph

```bash
kolid impact Server.addRoute     # who is affected, with file and confidence
kolid diff                       # risk of each symbol you edited
```

When no call is linked, Kolid searches the repository for the name, templates such as `.svelte` included, and says what it found: who uses it, that only tests do, or that nothing does. `UNKNOWN` is left for names that many symbols share, with places to look.

`kolid diff` also warns when a function you just wrote repeats one the repository has, and shows where the original is and how many callers it has. With `"duplicates": true` the warning is in `kolid check` too. It never blocks.

The MCP server (`kolid mcp`) has five read-only tools. `kolid_explore` returns the source, callers, callees and call path of the symbols you name.

| Language | Symbols and calls | SQL in code |
| :-- | :-- | :-- |
| TypeScript, JavaScript | functions, methods, JSX, inheritance, callbacks | yes |
| Python | functions, methods, attributes, inheritance | yes |
| Go | functions, methods, embedding, interfaces of the same package | yes |
| Rust | functions, methods, traits, workspace crates | yes |
| SQL | tables, columns, policies, named queries | yes |
| Prisma | models and columns | - |
| JSON | keys | - |

Kolid works next to tools that shorten command output, such as rtk. The write guard reads `rtk rm <file>` as `rm <file>`.

## GitHub Action

For agents without hooks, and for pull requests from people:

```yaml
- uses: actions/checkout@v4
  with:
    fetch-depth: 0
- uses: Krisada-M/Kolid@main
  with:
    allow-settings-change: ${{ contains(github.event.pull_request.labels.*.name, 'kolid-settings-approved') }}
```

The last two lines are optional. An agent that may edit labels or workflows can get around them.

## How well it works

- **Contracts:** across 282 merged commits from 11 open-source projects, 1 was blocked by mistake (0.4%). Applying only the migrations of those commits flagged 1,116 uses, all in files the real commit also changed. [Method and limits](evals/contracts/README.md)
- **Callers named correctly, against the TypeScript compiler:** 100% of functions and 96.5% of methods in NestJS; 99.9% and 91.2% in Vue. CI fails if these drop. [Script](evals/callgraph/run.mjs)
- **Calls linked in other languages**, on projects not used to write the rules: Python 94.2% and 91.7% (rich, celery), Go 95.7% and 99.9% (gin, caddy), Rust 91.2% and 79.6% (fd, axum). [Method](evals/languages/README.md)
- **Test selection:** keeps 99.1% to 99.9% of the tests that really run the edited function, measured with per-test coverage. In NestJS the average selection falls from 91 files to 47. [Method](evals/affected/README.md)
- **Speed:** on two cores, 7,500 files (coder) are indexed in 38 s into 73 MB. After an edit there, `kolid diff` takes 1.7 s. [Details](docs/adr/0005-smaller-store-and-threads.md)
- **Risk without linked callers:** `UNKNOWN` falls from 26-67% of functions, classes and constants to 1-11% in seven projects. With known calls hidden, the search still finds 98.9% to 100% of the files that make them. [Method](evals/risk/README.md)
- **Not measured yet:** how much it reduces broken work by real agents. [The runner is ready](evals/agent/README.md)

## Limits

- Indexing uses up to four threads, and up to about 1 GB of memory for each in a large repository. Set `KOLID_WORKERS=1` to use less.
- The gate is a guardrail, not a sandbox. After `hooks.stopMaxRetries` blocks (2 by default) the agent may stop.
- An agent that sets out to forge the test record can do it. `kolid verify` in CI is the check that counts.
- Test selection can miss code that nothing in the source names, such as code a compiler generates. Run the full suite in CI.
- Rust code that leans on traits for foreign types, as in axum, has more missing links than the rest. A symbol with no linked callers is judged by who uses its name, marked `name_match`. It stays `UNKNOWN` when many symbols share the name.
- `--probe` needs tests that load the source. It skips files whose tests run built output, and says so. In Go and Rust it cannot tell a mistake that does not compile from one that a test noticed, so it only makes mistakes that should compile.
- `kolid verify` runs `proof.command` from `kolid.json`. Use it in repositories you trust, like any test script.

## Development

```bash
pnpm install
pnpm typecheck && pnpm test && pnpm test:invariants
```

See [AGENTS.md](AGENTS.md), the [specification](docs/SPEC.md) and the [decisions](docs/adr).

## License

[MIT](LICENSE)
