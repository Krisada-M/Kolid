# Contract Gate replay

Measures how often the gate would block work that was fine, using migrations that real projects merged.

```bash
pnpm build
git clone https://github.com/coder/coder /tmp/coder
node evals/contracts/replay.mjs /tmp/coder list.tsv    # "<commit>\t<migration path>" per line
```

`list.tsv` holds commits that add a migration with `DROP` or `RENAME`.

- **whole**: the commit as merged. It passed review and CI, so every block is presumed wrong.
- **alone**: only its migrations on top of the parent. `aloneConfirmed` counts blocked uses in files that the real commit also changed.

## Results (2026-12-23)

| Project | Commits | whole: blocked | alone: blocked | alone: confirmed uses |
| :-- | --: | --: | --: | --: |
| coder | 60 | 0 | 42 | 774 / 774 |
| windmill | 38 | 0 | 24 | 164 / 164 |
| memos | 37 | 0 | 0 | 0 / 0 |
| ente | 4 | 0 | 2 | 19 / 19 |
| hyperswitch | 40 | 0 | 0 | 0 / 0 |
| formbricks | 40 | 1 | 0 | 0 / 0 |
| zitadel | 16 | 0 | 2 | 17 / 17 |
| authelia | 10 | 0 | 0 | 0 / 0 |
| mattermost | 9 | 0 | 1 | 1 / 1 |
| woodpecker | 3 | 0 | 0 | 0 / 0 |
| **All** | **257** | **1 (0.4%)** | **71** | **975 / 975** |

- The gate rules were tuned on the first four projects. On the other six, the first run blocked 3 of 118 commits (2.5%). Two came from a clean-up script that is not a migration, which led to the rule that a history must have created what it drops.
- The one remaining block is a test helper that recreates the dropped columns on purpose.
- memos drops a table and rewrites its schema snapshot in the same commit, so its history no longer shows who made the table and the gate only warns.
- hyperswitch (Diesel) and formbricks (Prisma) build queries without SQL text, so the gate sees nothing there. It neither blocks nor protects.
- A confirmed file is not a confirmed line: the commit may have changed that file for another reason.
