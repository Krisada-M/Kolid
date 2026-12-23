# Test selection

`kolid affected` picks tests by symbol: a test is chosen when code it can run names what was edited. This eval checks that choice against what each test file really executes, from per-test coverage. Every executed function is treated as edited, one at a time.

```bash
pnpm build
# in the repo to measure: index it, then run each test file alone with an Istanbul JSON report
node evals/affected/run.mjs <indexed repo> <coverage dir>      # MAX=1000 samples large repos
```

## Results (2026-12-23)

| Project | Functions | Test files | Needed (mean) | By symbol | By file | Needed tests kept |
| :-- | --: | --: | --: | --: | --: | --: |
| Hono | 773 | 111 | 6.8 | 17.3 | 20.6 | 99.10% |
| Vue core | 1,000 (sampled) | 184 | 20.0 | 82.6 | 96.1 | 99.84% |
| chi (Go) | 169 | 34 | 6.7 | 17.0 | 31.1 | 99.91% |
| NestJS | 1,000 (sampled) | 308 | 4.6 | 46.6 | 91.3 | 99.85% |

- The rules were written against Hono. The first run on NestJS kept only 90%: decorators and constants computed when a file loads run in every test that loads it. That is now a rule, so the NestJS and Vue rows are not blind results. chi was measured after the rules were settled; one implicit method name was added since.
- What is still missed is code no source file names: Hono's JSX runtime, imported by the compiler (by-file selection misses it too), helpers Vue's compiler writes into generated code, and modules NestJS loads by name.
- Selection is for a fast answer while editing. Run the full suite in CI.
