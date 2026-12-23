# Calls in Python, Go and Rust

Compares each call Kolid links with where the language's own tool says it goes: pyright for Python, `go/types` for Go, rust-analyzer for Rust. Only calls into the repository count.

```bash
pnpm build
node evals/languages/run.mjs python <repo>
node evals/languages/run.mjs go <repo>
RUST_ANALYZER=<binary> RUST_SRC=<rust checkout>/library node evals/languages/run.mjs rust <repo> "" 2500
```

`SHOW=20` lists calls that are missing or wrong.

## Results (2026-12-23)

| Language | Project | Used while writing | Calls | Linked | Wrong |
| :-- | :-- | :-: | --: | --: | --: |
| Python | httpx | yes | 360 | 96.9% | 0% |
| Python | flask | yes | 258 | 94.6% | 0% |
| Python | rich | no | 900 | 94.2% | 0.44% |
| Python | celery | no | 774 | 91.7% | 0.26% |
| Go | cobra | yes | 696 | 100% | 0% |
| Go | chi | yes | 227 | 100% | 0% |
| Go | gin | no | 623 | 95.7% | 0% |
| Go | caddy | no | 6,149 | 99.9% | 0.05% |
| Rust | ripgrep | yes | 1,255 | 96.6% | 0.32% |
| Rust | just | yes | 897 | 86.4% | 0.22% |
| Rust | fd | no | 249 | 91.2% | 0.80% |
| Rust | axum | no | 673 | 79.6% | 0.15% |

- "Wrong" is mostly functions imported under another name, which this script cannot match, and Go files for another platform.
- What is missing in Rust: methods of traits implemented for types from other crates, and types only inference knows, such as the element of an empty `Vec`.
- Projects were cloned at their latest commit on the day. They are not pinned and CI does not run this.
