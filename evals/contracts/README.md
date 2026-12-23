# Contract Gate replay

Measures how often the gate would block work that was fine, using migrations that real projects merged.

```bash
pnpm build
git clone https://github.com/coder/coder /tmp/coder
node evals/contracts/replay.mjs /tmp/coder list.tsv    # "<commit>\t<migration path>" per line
```

`list.tsv` holds commits that add a migration with `DROP` or `RENAME`. A third argument is a pattern for other contract files, such as `'drizzle/.*\.sql$'` or `'env[^/]*\.(example|sample)$'`.

- **whole**: the commit as merged. It passed review and CI, so every block is presumed wrong.
- **alone**: only its migrations on top of the parent. `aloneConfirmed` counts blocked uses in files that the real commit also changed.

## Results (2026-12-23)

| Project | Commits | whole: blocked | alone: blocked | alone: confirmed uses |
| :-- | --: | --: | --: | --: |
| coder | 60 | 0 | 42 | 774 / 774 |
| windmill | 38 | 0 | 28 | 218 / 218 |
| memos | 37 | 0 | 0 | 0 / 0 |
| ente | 4 | 0 | 2 | 19 / 19 |
| hyperswitch (Diesel) | 40 | 0 | 14 | 24 / 24 |
| formbricks (Prisma) | 40 | 1 | 27 | 54 / 54 |
| openstatus (Drizzle) | 25 | 0 | 4 | 10 / 10 |
| zitadel | 16 | 0 | 2 | 17 / 17 |
| authelia | 10 | 0 | 0 | 0 / 0 |
| mattermost | 9 | 0 | 0 | 0 / 0 |
| woodpecker | 3 | 0 | 0 | 0 / 0 |
| **All** | **282** | **1 (0.4%)** | **119** | **1,116 / 1,116** |

- The gate rules were tuned on the first four projects. On the other six, the first run blocked 3 of 118 commits (2.5%). Two came from a clean-up script that is not a migration, which led to the rule that a history must have created what it drops.
- The one remaining block is a test helper that recreates the dropped columns on purpose.
- memos drops a table and rewrites its schema snapshot in the same commit, so its history no longer shows who made the table and the gate only warns.
- openstatus was not used while writing the ORM rules. hyperswitch first had one wrong block: `v2_compatible_migrations` was taken for a version directory. That is fixed.
- A confirmed file is not a confirmed line: the commit may have changed that file for another reason.

## Environment variables

Commits that remove a name from an env template, from projects not used while writing the rule:

| Project | Commits | whole: wrong blocks | alone: blocked uses |
| :-- | --: | --: | --: |
| documenso | 11 | 0 | 2, both confirmed |
| langfuse | 40 | 0 | 0 |
| trigger.dev | 18 | 0 | 0 |

- Most code guards its variables or validates them in one place, so the gate mostly warns.
- langfuse also showed two mistakes in the SQL gate, both fixed: ClickHouse parameters such as `{traceId: String}` were read as columns, and a table that two databases share was tied to the wrong one. Such a table now only warns, which costs one block in mattermost. One block remains in langfuse, over SQL and not a variable: a test helper that still queries a dropped table behind a flag.
- Endpoints and config keys were not replayed, so they only warn.
