# Kolid — Final Architecture & Engineering Specification (v0.1 -> v1.0)

> **Mission:** ยุบสคริปต์ 4 เครื่องมือ (`codegraph` + `gitnexus` + `cgc` + `graft`) และ KSD v1 (`ksd-engineering` + `ksd-intelligence`) ให้เหลือ **Deterministic Engineering Control Plane ตัวเดียว** บน Clean-Room Monorepo (Node.js 22.5+ / `node:sqlite`) ที่แม่นยำข้าม **TypeScript, Rust, SQL, JSON**, ไม่เพี้ยนตอนสลับ branch/worktree, ประหยัดโทเคน และคุม AI Coding Agent ได้จริง

---

## 1. Non-Negotiable Invariants (กฎเหล็ก 8 ข้อของระบบ)

ทุก PR ใน `kolid` ต้องผ่านกฎเหล่านี้โดยไม่มีข้อยกเว้น (บังคับตรวจด้วย CI tests):

1. **Language-Agnostic Kernel:** โค้ดใน `packages/kernel`, `packages/store`, `packages/analyze` และ `packages/sarif` **ห้าม** อ้างอิงชื่อภาษา (`typescript`, `rust`, `sql`, `json`) หรือ AST ของภาษาใดโดยตรง ต้องคุยผ่าน `DomainProvider` interface และ Canonical Graph เท่านั้น
2. **Strict Lazy-Engine Boundary:** Read path (`kolid hook`, `kolid status`, `kolid query`) ห้าม import WASM parser, SCIP runner หรือ heavy analyzer เพื่อให้ `PreToolUse` จบใน `< 40 ms`
3. **No Bundled Compilers / No Native C++ Builds:** ห้ามฝังคอมไพเลอร์ลง repo ใช้ `node:sqlite` โดย `packs/ts` ใช้ `tree-sitter` WASM ที่แนบมาใน npm bundle ส่วน pack อื่นใช้ parser ที่เขียนด้วย TypeScript เอง (parser ใหม่ต้องเป็น WebAssembly เท่านั้น) เพื่อให้ติดตั้งข้าม Linux/macOS/WSL2 ได้โดยไม่ต้องมี `g++`/`python3`
4. **Honest Uncertainty Contract:** ทุก edge ต้องมี `provenance` และ `confidence` ส่งครบถึงชั้น MCP ห้ามตัดทิ้ง หาก resolve ไม่ได้หรือเจอ dynamic boundary ต้องคืน `risk: "UNKNOWN"` หรือ `NoConfidentMatch` เสมอ ห้ามเดาเงียบๆ
5. **Zero-Destructive Config Management:** `kolid init` ห้ามใช้ `JSON.parse` ที่ fallback เป็น `{}` แล้วเขียนทับไฟล์คอนฟิกของผู้ใช้ (`.claude/settings.json`, `.gitignore`, `.mcp.json`) หากไฟล์มี syntax error หรือ merge conflict marker ให้ abort ทันที ห้ามเขียนผ่าน symlink และห้ามฝัง absolute path ลงไฟล์ที่ commit เข้า Git
6. **Disk is Source of Truth (`O(changed)`):** ความสดใหม่ของกราฟยึด `git diff` + `content_hash` (XXH3-64) บนดิสก์ ไม่พึ่ง background file watcher ที่ค้างหรือล็อกไฟล์
7. **WASM & SQLite Safety:** ทุกการพาร์ส WASM ต้องเรียก `tree.delete()` ใน `finally` เสมอ, ทุก write transaction ต้องใช้ `BEGIN IMMEDIATE`, ห้ามใช้ `immutable=1` กับ Live DB และต้องปิด file handle ทันทีหลังจบคำขอ
8. **Zero Repo Bloat:** ห้าม commit `dist/`, `.scratch/`, หรือ raw benchmark JSON dumps ลง `main`

---

## 2. โครงสร้าง Clean-Room Monorepo

```text
kolid/
├── AGENTS.md                   # <= 100 บรรทัด: แผนที่ repo + คำสั่งพิสูจน์งานเดียวจบ
├── GLOSSARY.md                 # Ubiquitous language ของ Kolid
├── kolid.json                  # Config ของโปรเจกต์ (strict JSON Schema)
├── packages/
│   ├── kernel/                 # Canonical types, SCIP URI normalizer, Provenance enum, DomainProvider interface
│   ├── store/                  # node:sqlite wrapper (Node 22.5-26+), Base+Delta schema, UnifiedReadView, Reconciler
│   ├── ingest/                 # Lazy-loaded: domain registry, plugin loader, SCIP importer (v0.2)
│   ├── analyze/                # TypeScript Bounded Reverse BFS, Cycle Detection, Scope-Balanced Ranking, Cross-Boundary Synth
│   ├── sarif/                  # SARIF 2.1.0 Aggregator, Context-Anchored Fingerprinting, One-Way Ratchet, Pure Merge Driver
│   ├── harness/                # Safe Lifecycle Hooks (PreToolUse/Stop/WorktreeRemove) + Pure TS Policy Engine
│   ├── mcp/                    # Stateless MCP Server (5 tools, compact text/markdown + structured output)
│   └── cli/                    # Thin CLI entry (`kolid init|index|impact|diff|check|hook|mcp|status`)
├── packs/                      # Declarative Domain Packs (ts, rust, sql, json)
├── skills/                     # Portable SKILL.md (Progressive Disclosure แตกจาก practices.json เดิม)
└── evals/                      # Salvage 8 Real Bug Fixtures จาก ksd-engineering + Holdout Set + Precision Torture Suite
```

---

## 3. Storage & Multi-Branch Worktree Engine (`packages/store`)

### 3.1 ตำแหน่งจัดเก็บและการรับมือ Windows / WSL2
* **ปกติ (Native FS):** เก็บไว้ที่ `<git-common-dir>/kolid/` เพื่อแชร์ `base` ข้าม worktree และไม่ทำ source tree สกปรก
* **Auto-Fallback บน 9P / DrvFs / Network Mount (เช่น `/mnt/c/...` บน WSL2):** ตรวจ filesystem mount ตอนเปิด DB หากไม่ใช่ native POSIX FS ให้ย้ายอัตโนมัติไปเก็บที่ `$XDG_CACHE_HOME/kolid/<repo-hash>/` เพื่อกัน SQLite WAL deadlock/corruption

```text
<kolid-cache-root>/
├── bases/
│   ├── base-<sha1>.db          # Read-only snapshot (?mode=ro, ห้ามใช้ immutable=1)
│   └── base-<sha2>.db          # LRU เก็บ 2-3 commits ล่าสุด รองรับ branch ที่ยังไม่ rebase
└── worktrees/
    └── wt-<worktree-hash>/
        └── delta.db            # WAL mode + busy_timeout=5000 + BEGIN IMMEDIATE
```

### 3.2 Core SQLite Schema (ดูฉบับเต็มใน `docs/SQLITE_SCHEMA.sql`)
* `files`, `nodes`, `edges` (พร้อม `UNIQUE(source_uri, target_uri, kind, IFNULL(line, -1), IFNULL(col, -1))`)
* `unresolved_refs` (พร้อม `name_tail` partial index สำหรับ retry อัตโนมัติเมื่อไฟล์ใหม่ถูกเพิ่มเข้ามา)
* `object_members` + `object_members_fts` (`detail=none, columnsize=0`) สำหรับ JSON/config (~30 ไบต์/แถว)
* `name_segment_vocab` (`WITHOUT ROWID`) สำหรับแตก camelCase/snake_case
* ใน `delta.db` เพิ่ม `delta_files`, `tombstones`, และ `graph_meta`

### 3.3 Multi-Branch Reconcile & Query Execution
* **On-Query Stat Reconcile (`reconcileWorktree()`):** ดูรายละเอียดและ pseudocode ใน `docs/MULTI_BRANCH_AND_MERGE_SPEC.md`
* **TypeScript Bounded Reverse BFS (ห้ามใช้ Cross-DB Recursive CTE):** โหลด `tombstones` เป็น `Set<string>` ใน RAM แล้วเดิน BFS ทีละ hop ผ่าน prepared statement แยก 2 DB (`base` + `delta`) พร้อม `visited` guard และเพดาน depth/nodes เพื่อคุม latency `< 50 ms`

---

## 4. 4-Domain Ingestion & Provenance Contract (`packages/ingest`, `packs/`)

| โดเมน | Fast Local (v0.1 — จบใน 5–10 วิ) | Background / CI Upgrade (v0.2) | SARIF Gate Tool | Cross-Boundary Edges |
| :--- | :--- | :--- | :--- | :--- |
| **TypeScript** | `tree-sitter` WASM + type resolver จาก syntax (`packs/ts/src/type-resolver.ts`) + `tsconfig` path alias resolver | `scip-typescript` (+ CST kind + Sweep-Line calls + namespaced `local N`) | Biome (`--reporter=sarif`) | `calls`, `imports`, raw SQL/ORM -> `sql://`, route -> `openapi://` |
| **Python** | `tree-sitter` WASM + name resolver (`packs/syntax/src/nominal.ts`) | - | - | `calls`, `imports`, SQLAlchemy/raw SQL -> `sql://`, `os.environ` -> `env://` |
| **Go** | `tree-sitter` WASM + name resolver, package = directory | - | - | `calls`, `imports` -> `go-pkg://`, raw SQL -> `sql://`, `os.Getenv` -> `env://` |
| **Rust** | `tree-sitter` WASM + name resolver, crate = `mod` tree | `rust-analyzer scip .` (isolated subprocess + timeout) | `cargo clippy \| clippy-sarif` + `cargo-audit` | `calls`, `implements`, `sqlx`/diesel -> `sql://`, `env::var` -> `env://` |
| **SQL (Postgres)** | hand-written extractor | `@pgsql/parser` WASM | Squawk / MigrationPilot (`--format sarif`) | `sql_table`, `sql_column`, `sql_rls_policy`, `GUARDED_BY_RLS`, lock risk |
| **JSON** | Native `JSON.parse` -> `object_members` (ข้ามไฟล์ > 512 KB / lockfiles) | `oasdiff` (เทียบ `merge-base`, `--allow-external-refs=false`) | Biome JSON + JSON Schema validator | `package.json` workspaces, `openapi://` contracts, protected configs |

**กฎ Cross-Boundary TS/Rust <-> SQL (กัน False Positive):**
* `cross_boundary_exact` (confidence `0.90+`): เฉพาะ raw SQL literal/macro ที่แกะได้ตรงๆ (`sqlx::query!`, `sql\`...\``) และ declarative schema (`schema.prisma`, Drizzle `pgTable`)
* `cross_boundary_inferred` (confidence `0.40`): การจับคู่ชื่อ table/column จาก string literal ทั่วไป ต้องติดป้ายชัดเจน ห้ามปนกับ exact edge

---

## 5. Governance: SARIF Ratchet, Pure Merge Driver & Safe Hooks

### 5.1 SARIF 2.1.0 One-Way Ratchet (`packages/sarif`)
* **Composite Key:** `toolName :: ruleId :: partialFingerprints["kolid/v1"]` คำนวณจาก `(relativeUri, enclosingSymbolUri, normalizedSnippetHash)`
* **Decision Matrix เทียบกับ `.kolid/baseline.sarif`:**
  * `new` (severity = `error`): **BLOCK** (`exit 1` ใน CI, `exit 2` ใน Stop hook)
  * `unchanged`: **PASS**
  * `absent`: **SHRINK** (หด baseline ลงอัตโนมัติแบบ One-Way Ratchet)
* **Pure Custom Git Merge Driver (`kolid baseline merge %O %A %B`):** ทำหน้าที่เดียวคือ **3-Way Set Intersection ($O \cap A \cap B$)** พร้อม Deterministic Sort และ Atomic Write ลง `%A` — หากพบรายการใหม่ที่ไม่อยู่ใน $O$ ให้คืน `exit 1` ทันที (ตรวจ Human Waiver ใน `kolid check` / CI Gate หลัง merge)

### 5.2 Safe Lifecycle Hooks & Policy (`packages/harness`)
ใช้ **Pure TypeScript Policy Function** (`< 5 ms`, ไม่ต้องแบก OPA Wasm สำหรับกฎ `< 50` ข้อ)

| Hook Event | นโยบาย Failure | งบเวลา | หน้าที่หลัก |
| :--- | :---: | :---: | :--- |
| **`PreToolUse`** | **Fail-Closed (`exit 2`)** | `< 40 ms` | Parse argv จริง บล็อก Protected Paths (`.env*`, `.kolid/baseline.sarif`, `.github/workflows/*`, Hook configs) และคำสั่งทำลายล้าง |
| **`Stop`** | **Fail-Closed (`exit 2`)** | `< 3 s` | รัน `kolid check --fast --ratchet` + ตรวจ `test_count > 0` (เช็ค `stop_hook_active` + ลิมิต 2 รอบ กัน infinite loop) |
| **`WorktreeRemove`** | **Fail-Open** | `< 100 ms` | ลบ `worktrees/wt-<hash>/delta.db` ที่ไม่ได้ใช้งานแล้ว |

---

## 6. Thin CLI & 5-Tool Stateless MCP Surface (`packages/cli`, `packages/mcp`)

**CLI Commands:** `kolid init`, `kolid index`, `kolid impact <target>`, `kolid diff [--base <ref>]`, `kolid check [--ratchet]`, `kolid hook <event>`, `kolid mcp`, `kolid status`

**5 Stateless MCP Tools (Read-Only โดยสถาปัตยกรรม, ปฏิเสธ path traversal ออกนอก `worktree_root`):**
1. **`kolid_explore`**: ค้นหา symbol (FTS5 + `name_segment_vocab`) แบบ monorepo scope-balanced หรือดึง API Skeleton ของไฟล์ (ตัด body ทิ้ง)
2. **`kolid_impact`**: คำนวณ Blast Radius ข้าม TS/Rust <-> SQL <-> JSON พร้อม `provenance` ทุก edge และ `risk: UNKNOWN` เมื่อไม่มั่นใจ
3. **`kolid_diff`**: สรุปผลกระทบของ working tree / Git diff เทียบ `base_ref` พร้อมธง `partial`/`truncated`
4. **`kolid_check`**: รัน SARIF 2.1.0 Ratchet + Cycle Detection คืนเฉพาะ `"new"` violations พร้อมคำแนะนำวิธีแก้
5. **`kolid_status`**: แสดงสถานะ Base vs Delta, ความครอบคลุม AST/SCIP และรายการไฟล์ที่ `parse_status = 'failed'`

---

## 7. Phased Roadmap & Explicit Non-Goals

| เฟส | ระยะเวลา (Full-time + AI) | Deliverables | Exit Criteria |
| :--- | :---: | :--- | :--- |
| **v0.1 — Ship Now** | **2–3 สัปดาห์** | `kernel`, `store` (Base+Delta+WSL2 safe), `ingest` (WASM TS/Rust + `@pgsql/parser` + JSON `object_members`), `analyze` (TS BFS + Cycles), `sarif` (Ratchet), `harness` (Safe Hooks), `cli` + 5 MCP tools, Salvage 8 Eval Fixtures | **ลบฟังก์ชัน `graph` 4 ตัวเดิมได้จริง**, `kolid init` `< 10s`, `PreToolUse` `< 40ms`, ผ่าน Precision Torture Suite และ 8 Eval Fixtures |
| **v0.2 — Compiler Precision** | **2 สัปดาห์** | Async/CI SCIP Importer (`scip-typescript`, `rust-analyzer scip` + Sweep-Line), Pure Custom Git Merge Driver, `oasdiff` OpenAPI check, Git Co-change Coupling | Call graph แตะ `98%+`, merge `.kolid/baseline.sarif` ข้าม branch ไร้ conflict |
| **v1.0 — Production & Team** | **2–3 สัปดาห์** | On-Demand LSP Helper (TS/Rust dirty escalation), GitHub Action, `.kolid/learnings/` (Synthetic Scars), Publish `@kolid/cli` (`< 15 MB`) | Time-to-First-Wow `< 3 นาที` บน repo ใหม่, Zero-destructive config test ผ่าน 100% |

**Explicit Non-Goals (ตัดทิ้งชัดเจนใน v0.1–v0.2):**
* GCF Custom Wire Format (รอ A/B test ใน eval หลัง v0.2)
* OPA Rego Wasm (ใช้ Pure TS Policy Function แทน)
* Leiden Community Clustering, in-toto/SLSA v1.0 Receipts, OTel GenAI Spans, Refute-or-Promote Adversarial Review
* LLM `--deep` summarization ในแกนหลัก (Kolid ต้อง 100% deterministic และไม่ต้องใช้ API key)
