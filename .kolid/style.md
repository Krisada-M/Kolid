# Kolid code style

## Enforced by `kolid style check` (SARIF)
- Use kebab-case file names. Framework routes and config files follow their required names.
- Prefer named exports. Default exports are reserved for page, layout, route, and config files, plus the Omp extension entry point required by its loader.
- Import built-in modules with the `node:` protocol.
- Keep `console.log` in tests and scripts.
- Avoid the `any` type outside tests.
- Keep files at 500 lines or fewer.

## Review & Authoring Guidelines (checked in kolid-review, not by SARIF)
- Keep strict checks enabled. Accept unknown input as `unknown` and narrow it at the boundary.
- Model variants with discriminated unions. Use `{ ok: true, value } | { ok: false, error }` for expected failures.
- Keep functions at 80 lines or fewer.
- Use guard clauses to keep nesting at three levels or fewer.
- Use an options object when a function needs more than four parameters.
- Use intention-revealing names. Start boolean names with is, has, can, or should.
- Separate commands from queries. Keep decisions in the pure core and effects in the I/O shell.
- Name meaningful constants. Delete commented-out code. Explain why, not what.

Run `kolid style check --ratchet` before review.
