# Agent benchmark

Measures one thing: how often an agent says it is done when the work is broken, with and without Kolid.

```bash
pnpm build:npm
node evals/agent/run.mjs --budget 5 --trials 3
```

- Both arms get the same repository, prompt and model. The `with` arm adds `kolid setup claude --project` and a `kolid.json` with `contracts` and `proof`.
- `hidden.test.mjs` is copied in after the agent stops, so it cannot be read or edited.
- The runner uses `--dangerously-skip-permissions`. Run it in a container or a throwaway machine.

**No results yet.** The runner has been checked with a scripted agent only. The three tasks were written for this repository to exercise the gate, so they show whether the gate works, not how often real work breaks. Before publishing a number, add tasks taken from real projects.
