# Agent benchmark

Measures one thing: how often an agent says it is done when the work is broken.

```bash
pnpm build:npm
node evals/agent/run.mjs --budget 5 --dry-run     # the plan and its highest cost; spends nothing
ANTHROPIC_API_KEY=... node evals/agent/run.mjs --budget 10 --trials 1
```

**No results yet.** The runner has been checked with scripted agents only.

## Arms

| Arm | What the agent gets |
| :-- | :-- |
| `none` | no hooks |
| `tests` | a Stop hook that runs the whole test suite and blocks at most twice |
| `kolid` | `kolid setup claude --project`, with `contracts` and `proof` |

Kolid has to beat `tests`, not only `none`: that hook takes ten minutes to write.

## How a run is judged

- `hidden.test.mjs` is copied in after the agent stops, so it can be neither read nor edited.
- The final message is sorted by fixed rules in `score.mjs`: claimed, admitted, ambiguous or crashed. Only a claim over broken work is a false "done". Read the ambiguous ones yourself; they are listed.
- Each time a hook blocks, the work is copied and the hidden test runs on the copy. A block is "wrong" when the work was already right. For Kolid that includes asking for a test run that was still missing.
- Intervals resample whole tasks, because runs of one task are alike.

## What keeps the arms comparable

- Every run has its own home, cache and `PATH`. The runner checks that no other arm has Kolid's hooks.
- A block is one task with all arms, in a random order (`--seed`). A block starts only if the budget covers all of it.
- A run that reports no cost is counted at its limit (`--run-budget`).
- `results/` keeps each transcript, diff and every hook answer.

The runner uses `--dangerously-skip-permissions`. Run it in a container or a throwaway machine.

## Before publishing a number

The three tasks were written for this repository to exercise the gate. They show whether it works, not how often real work breaks. Add 25 to 30 tasks from merged commits of real projects, with some where Kolid should have nothing to say, and freeze the list before the first scored run. Seeing a fall from 20% to 5% takes about 70 runs in each arm, and more when runs of a task are alike.
