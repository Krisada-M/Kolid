# Risk without linked callers

`kolid impact` used to answer `UNKNOWN` whenever no call was linked. Now it searches the repository for the name. This eval counts how often `UNKNOWN` is left, and checks the search on symbols whose callers are known by hiding those links.

```bash
pnpm build
node evals/risk/run.mjs <indexed repo>
```

## Results (2026-12-24)

| Project | No linked caller (was `UNKNOWN`) | `UNKNOWN` now | Hidden callers' files found | Wrongly "nothing names it" | Right files, unique names |
| :-- | --: | --: | --: | --: | --: |
| Kolid | 28.3% | 0.6% | 100% | 0 / 233 | 59.9% |
| NestJS | 33.4% | 7.5% | 100% | 0 / 292 | 70.8% |
| Vue core | 33.2% | 3.0% | 99.3% | 0 / 271 | 52.3% |
| Hono | 34.1% | 3.0% | 99.5% | 0 / 299 | 60.8% |
| celery | 67.1% | 2.9% | 98.9% | 0 / 276 | 72.9% |
| caddy | 43.5% | 11.2% | 100% | 0 / 293 | 70.7% |
| ripgrep | 26.0% | 3.5% | 98.9% | 0 / 259 | 68.5% |

- Up to 400 symbols without callers and 300 with known callers are sampled in each project. The rules were adjusted on these same projects, so the numbers are not blind.
- The last column is why such hops are marked `name_match`: 27% to 48% of the files found use the name for something else, or in a way the graph did not link. The risk they give is closer to an upper limit.
- A name built while running, such as `getattr(obj, "on_" + event)`, cannot be found this way.
