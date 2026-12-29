# Kolid

[English](README.md)

> **Mission:** ยุบสคริปต์ 4 เครื่องมือ (`codegraph` + `gitnexus` + `cgc` + `graft`) และ KSD v1 (`ksd-engineering` + `ksd-intelligence`) ให้เหลือ **Deterministic Engineering Control Plane ตัวเดียว** บน Clean-Room Monorepo (Node.js 22.5+ / `node:sqlite`) ที่รองรับ **TypeScript, Rust, SQL, JSON** แบบไม่เพี้ยนตอนสลับ branch/worktree

## ความต้องการของระบบ
- **Node.js `>= 22.5.0`** (ใช้ `node:sqlite` ในตัว, zero native addons, zero runtime dependencies)
- รองรับ **Bun `1.4+`** สำหรับรัน CLI ได้เช่นกัน

## ติดตั้ง (Global CLI)

After the first public npm release, install the prebuilt package from npmjs.com:

```bash
npm install -g @krisada-m/kolid
```

If you previously installed from GitHub Packages, remove the old `@krisada-m` registry
mapping from your npm configuration before installing from npmjs.com.

To install from Git source instead (npm 12+):

```bash
npm install -g --allow-git=root --allow-scripts=@krisada-m/kolid github:Krisada-M/Kolid
```

ถอนการติดตั้ง:
```bash
npm uninstall -g @krisada-m/kolid
```

ติดตั้งจากเครื่องที่ clone repo ไว้ (สำหรับพัฒนา):
```bash
pnpm install
pnpm build:npm
npm install -g .
```

## วิธีใช้งาน

### 1. เริ่มต้นในโปรเจกต์
```bash
cd /path/to/your-project

# คำสั่งเดียวจบ: หา branch หลัก คำสั่งเทสต์ และ agent ที่ใช้ (Claude Code, Codex, Cursor) แล้วเขียน kolid.json,
# ติดตั้ง MCP, skills, Stop hook และตรวจด้วย kolid doctor
# จะลองรันเทสต์หนึ่งไฟล์ก่อน ถ้าไม่ผ่านจะไม่เปิด proof; ไม่แก้ kolid.json ที่มีอยู่แล้ว; ดูแผนก่อนด้วย --dry-run
kolid setup
```

หรือทำทีละขั้น:

```bash
# สร้าง kolid.json และผูก PreToolUse hook เข้า .claude/settings.json
# (abort ทันทีถ้าเจอ symlink, JSON เสีย หรือ merge conflict markers)
kolid init

# สร้าง Base Store (รองรับ TS/JS, Rust, SQL, JSON, Go; อัตโนมัติย้ายออกจาก WSL2 /mnt/* ไป $XDG_CACHE_HOME)
# base-<sha>.db อ่านจาก commit ที่ merge-base เท่านั้น; ไฟล์ที่แก้ค้าง/untracked ไปอยู่ใน Delta Overlay
kolid index
# HUD บน TTY: KOLID_ACCENT=gold|cyan|emerald|violet|crimson|mono; NO_COLOR=1 หรือจอแคบ < 72 คอลัมน์ = ASCII 1 บรรทัด
# ไม่มี output บน stderr เมื่อ non-TTY, CI=true, TERM=dumb, --no-progress หรือ --quiet
```

หลังอัปเกรด Kolid ให้รัน `kolid index` ใหม่หนึ่งครั้ง เพราะ Base Store เดิมยังเก็บกราฟจาก extractor รุ่นเก่า

ดูตัวอย่างการตั้งค่าได้ที่ `kolid.example.json` (schema: `kolid.schema.json`)

### ด่านก่อนจบงาน (v0.2)

```bash
kolid setup claude --project   # หรือ codex, cursor: ติดตั้ง MCP, skills และ Stop hook
kolid affected                 # เทสต์ที่ได้รับผลกระทบจากงานปัจจุบัน
kolid verify                   # รันทุกเทสต์ที่ไปถึงไฟล์ที่แก้ แล้วบันทึกผลคู่กับโค้ดชุดนี้
kolid verify --probe           # ลองใส่ข้อผิดพลาดเล็ก ๆ ในสำเนาของงาน แล้วบอกว่าจุดไหนไม่มีเทสต์รู้
kolid scope set src/ui         # งานนี้แก้ได้เฉพาะ src/ui กับเทสต์; คนเท่านั้นที่ขยายหรือยกเลิกได้
kolid doctor                   # ตรวจว่า agent จะใช้ Kolid ได้จริง และบอกวิธีแก้
kolid style learn              # เสนอกฎจากธรรมเนียมของ repo; รับด้วย --accept <id>
```

Stop hook จะบล็อกเมื่อ:
- `"contracts": true` และมีโค้ดหรือ schema ของ ORM (Prisma, Drizzle, Diesel, SQLAlchemy) ใช้ตารางหรือคอลัมน์ที่ migration ลบหรือเปลี่ยนชื่อไปแล้ว
- `"contracts": true` และมีโค้ดที่พังเมื่อขาด env var ซึ่งถูกลบออกจาก `.env.example`
- ตั้ง `"proof": { "command": "pnpm vitest run {files}" }` ไว้ แต่เทสต์ที่เกี่ยวยังไม่ผ่านกับโค้ดชุดนี้
- มีไฟล์ที่แก้นอกขอบเขตที่ตั้งด้วย `kolid scope set`
- โค้ดใหม่ผิดกฎที่รับไว้ เช่น import ย้อนทิศ

`kolid diff` เตือนเพิ่มโดยไม่บล็อก: endpoint ที่หายจาก OpenAPI, key ที่หายจาก `config/*.json` และฟังก์ชันใหม่ที่ซ้ำกับของเดิม (`DUPLICATE`)

`kolid check` เตือนเมื่อมีการลดมาตรฐาน เช่น ข้ามหรือลบเทสต์ ลด assertion ใส่ `@ts-ignore` โดยไม่บอกเหตุผล หรือ `catch` ว่าง ตั้ง `"standards": "block"` เพื่อให้บล็อก หรือ `"off"` เพื่อปิด

`kolid check`, `kolid verify` และ Stop hook จะไม่ผ่านถ้าไม่มีอะไรให้เทียบ เช่น ไม่มี branch ตาม `baseRef` หรือเป็น shallow clone ข้อความจะบอกวิธีแก้

`kolid affected` เลือกเทสต์จากฟังก์ชันที่แก้ ใช้รันเร็ว ๆ ระหว่างแก้งาน ส่วน `kolid verify` รันทุกเทสต์ที่ไปถึงไฟล์ที่แก้ เพื่อลดโอกาสหลุด ถ้าต้องการให้ด่านใช้ชุดเล็กด้วย ให้ตั้ง `"selection": "symbol"` ใน `proof` ภาษาที่ติดตามการเรียกได้คือ TypeScript, JavaScript, Python, Go และ Rust

### 2. วิเคราะห์กราฟโค้ด
```bash
# ดูสถานะ Base Store / Delta Overlay / tombstones / ไฟล์ที่ parse ไม่ผ่าน
kolid status
# + coverage ของโค้ดที่รองรับ (แยกไฟล์ non-code ออก), คุณภาพกราฟ และ worktree sync (in-sync | drift-detected)
kolid status --coverage [--json]

# ดูผลกระทบย้อนกลับ (upstream blast radius) พร้อม provenance, confidence และ risk (LOW/MEDIUM/HIGH/UNKNOWN)
kolid impact <symbol-or-path>
# ตัวอย่าง: kolid impact sql://table/users

# สรุปผลกระทบจากการเปลี่ยนแปลงใน worktree ปัจจุบันเทียบกับ Base Store
kolid diff
```

กราฟ TypeScript/JavaScript มี edge เหล่านี้:

| Edge | ความหมาย |
| :--- | :--- |
| `calls` | เรียกฟังก์ชัน, method (`Class.method`) หรือ constructor |
| `renders` | ใช้เป็น JSX element |
| `references` | ส่งฟังก์ชันหรือ class เป็นค่า เช่น `app.use(handler)` |
| `extends`, `implements` | สืบทอด class หรือ interface |
| `dispatches` | เรียกผ่าน type แม่แล้วอาจไปถึง method นี้ |

`kolid impact` รับ URI, ชื่อ หรือ `Class.method` ถ้าชื่อซ้ำจะรวมผลของทุก definition และแสดงรายการ URI ให้เลือก

### 3. SARIF 2.1.0 One-Way Ratchet & Git Merge Driver
```bash
# ตรวจไฟล์ SARIF เทียบกับ baseline (บล็อกเฉพาะ finding ใหม่ และหด baseline อัตโนมัติเมื่อของเก่าหาย)
kolid check --input report.sarif --ratchet

# ระบุ baseline path / severity / อัปเดต baseline
kolid check --input report.sarif --baseline .kolid/baseline.sarif --fail-on error --update-baseline

# Git merge driver สำหรับรวม .kolid/baseline.sarif (O ∩ A ∩ B)
kolid baseline merge <base:%O> <ours:%A> <theirs:%B> [path:%P]
```

> `kolid check` รับไฟล์ SARIF ผ่าน `--input` ส่วน `sarif.tools` จาก `kolid.json` จะรันใน `kolid check` และ `kolid hook stop` เฉพาะเมื่อผ่าน trust gate (`--allow-plugins` หรือ `KOLID_ALLOW_PLUGINS=1`)

`kolid check` takes the severity and the baseline from `sarif` in `kolid.json`, with or without `--input`, so CI and the Stop hook agree. `--fail-on` and `--baseline` win over it.

With `style` configured in `kolid.json`, `kolid check` includes style findings unless you supply `--input`.

```bash
kolid style init
kolid style check --ratchet
```

`kolid style init` adds the `matt-result-clean` profile and creates `.kolid/style.md`. `--force` refreshes the guide and leaves your existing style configuration intact. `kolid style check` audits files Git does not ignore (`git ls-files -co --exclude-standard`). Function length, nesting depth, parameter count, and the Result pattern are review and authoring guidelines in `.kolid/style.md`; `kolid-review` checks them, SARIF does not.

An unsafe or invalid `kolid.json` makes `kolid check` and `kolid style` exit `2`; blocking findings exit `1`.

### 4. ติดตั้ง Skills & MCP เข้า `omp` และ `agy`

ติดตั้ง `agy` แบบ global พร้อม hooks (Antigravity CLI 1.5.22 หรือ App 2.38.0 ขึ้นไป):

```bash
kolid setup agy
# รันสองบรรทัดนี้จาก checkout ของ Kolid
agy plugin validate --strict ./integrations/agy
agy plugin install ./integrations/agy
```

เปิด `agy` ใหม่แล้วใช้ `/hooks` ดู hooks ที่โหลด Plugin ตรวจเฉพาะ Git workspace ปัจจุบันที่มี `kolid.json` เป็นไฟล์ปกติที่ root ถ้าตั้ง `style` ไว้ จะเตือนเฉพาะไฟล์ที่แก้โดยไม่เปลี่ยน baseline ส่วน Stop ขอให้ agent ทำต่อได้ไม่เกินหนึ่งครั้งเมื่อ ratchet หรือ proof ที่ตั้งไว้ไม่ผ่าน โดยไม่รัน checker ที่ repo กำหนดเอง

เปิดแถบสถานะเสริมใน `agy` CLI:

```text
/statusline node "$HOME/.gemini/config/plugins/kolid-workspace/scripts/adapter.mjs" status
```

คำสั่งนี้ตั้ง custom status line ใหม่ ถ้ามีคำสั่งเดิมอยู่ ให้เก็บไว้เว้นแต่ต้องการเปลี่ยน หากต้องการแสดงแถบเดิมของ `agy` ควบคู่กัน ให้ตั้ง `"stack_with_default": true` ใน `statusLine` ของ `~/.gemini/antigravity-cli/settings.json`

แต่ละ repo ยังต้องรัน `kolid init` และ `kolid index` ตามปกติ ใช้ `kolid style init` เมื่อต้องการเปิดตรวจ style

คำสั่งสำหรับติดตั้งเฉพาะ Skills และ MCP:
```bash
kolid setup omp              # ~/.omp/agent/skills/kolid* + ~/.omp/agent/mcp.json
kolid setup agy              # ~/.gemini/config/skills/kolid* + ~/.gemini/config/mcp_config.json
kolid setup all              # ติดตั้งทั้งคู่ในคำสั่งเดียว
kolid setup all --project    # ติดตั้งเฉพาะในโปรเจกต์ปัจจุบัน (.omp/, .mcp.json, .agents/)
kolid setup agy --http 3847  # ตั้งค่าใช้ Shared Stateless HTTP MCP สำหรับ /swarm
kolid setup all --dry-run    # ตรวจแผนโดยไม่เขียนไฟล์
```

Use `kolid plugin list` to inspect repo plugins and integration status. `kolid plugin sync --target all --scope project --dry-run` previews symlinks and MCP changes. Remove `--dry-run` to apply them. Without `--scope`, sync targets your home directory. For `omp`, sync also links the extension (`extensions/kolid`), which shows index coverage, worktree drift, and style errors under the footer and needs `kolid` on your `PATH`. The line animates while edit and command tools run; `/kolid-pulse` plays one cycle to check redraws and colors. When a project has `.kolid/style.md` or a `style` field in `kolid.json`, the extension adds the guide to the agent's system prompt and runs `kolid style check` after file edits, returning violations to the agent at most twice per prompt. It never changes the baseline; in a project with existing violations, record them once with `kolid style check --update-baseline`. `/kolid-style strict|warn|off` saves this globally in `$XDG_CONFIG_HOME/kolid/style.json` (or `~/.config/kolid/style.json`), so it applies across sessions and is also read by the `agy` edit hook; `KOLID_ACCENT` (`gold`, `cyan`, `emerald`, `violet`, `crimson`, `mono`) sets the accent color and `NO_COLOR` switches to plain ASCII. Sync keeps an existing `mcpServers.kolid` entry as is (HTTP transport, `env`, custom command) and prints `MCP: existing entry kept`; pass `--force-mcp` to replace it with the default stdio entry.

Repo plugins are disabled by default. `index`, `impact`, and `diff` can load domain plugins. `check` and the Stop hook can run checker plugins and `sarif.tools` commands unless you supply `--input`. To opt in, pass `--allow-plugins` or set `KOLID_ALLOW_PLUGINS=1`. Enable plugins only in repositories you trust. The entry path is confined to the repository, but the code runs with your process permissions.

If `kolid.json` has merge conflict markers or invalid JSON, `kolid hook pre-tool` still enforces the default protected paths and allows only edits to `kolid.json` itself (file-edit tools, or `git checkout|restore [--theirs|--ours] kolid.json`). A symlinked `kolid.json` blocks every tool call.

Add a `plugins` array to `kolid.json`. Each entry needs `id`, `type` (`domain` or `checker`), and a repository-relative `module` path. Use `enabled: false` to skip an entry. A domain module exports a `DomainProvider` as `default` or `provider`. A checker exports `default` or `check`, receives `{ repoRoot, files }`, and returns a SARIF 2.1.0 object or JSON string.

A domain provider whose `extract` returns `unresolvedRefs` **must** implement `resolveModule`. Without it those refs are never linked: Kolid does not match by name alone.

- Write each ref's `targetName` as `<module>#<name>` and set `nameTail` to `<name>`.
- `resolveModule({ repoRoot, relativePath, specifier, files })` returns the repo-relative file that `specifier` means from `relativePath`, or `undefined` for external modules.
- When `files` is set (indexing a commit), read other files only through it, in both `resolveModule` and `extract`. Reading from disk would leak uncommitted content into the base store.

Trusted domain plugins use a separate graph cache keyed by worktree, ordered enabled domains, and each validated entry module's bytes. `index`, `impact`, and `diff` select that cache with `--allow-plugins` or `KOLID_ALLOW_PLUGINS=1`; without active trusted domains they use the default cache. `status` and MCP use the default cache. Build a trusted cache with `kolid index --allow-plugins` before querying it. Rebuild after changing domain plugin configuration or code, including imported modules: the key tracks entry module bytes, not transitive imports. Use `kolid index` with `KOLID_ALLOW_PLUGINS` unset to rebuild the default cache.

### 5. MCP Server (5 Read-Only Tools)
```bash
kolid mcp
```

เปิด MCP server ผ่าน stdio (JSON-RPC 2.0) โดยมี 5 tools (ทุกตัวเป็น read-only):
- `kolid_explore` (`query` หรือ `filePath`) — ค้นหา symbol หรือดู File API Skeleton
- `kolid_impact` (`target`, `maxDepth`) — ดู blast radius พร้อม `provenance` และ `confidence`
- `kolid_diff` — สรุปผลกระทบจากไฟล์ที่แก้ใน delta overlay
- `kolid_check` — ตรวจ import cycles (Tarjan SCC)
- `kolid_status` — ดูจำนวน base/delta/tombstones และ `failedFiles`

*(โมดูล HTTP MCP server `startStatelessMcpHttpServer` มีอยู่ใน `@kolid/mcp` แล้ว แต่ยังไม่ต่อ flag `--http` ใน CLI)*

### 6. Hooks & Agent Skill
```bash
kolid hook pre-tool                                      # บล็อกการแก้ protected paths (exit 2)
kolid hook stop                                          # รัน SARIF ratchet gate จาก kolid.json พร้อม anti-loop guard
kolid hook post-tool                                     # deprecated: does nothing, exits 0
kolid hook worktree-remove [cacheRoot] <worktreeHash>    # ลบ delta.db ของ worktree ที่ปิดแล้ว
```

#### `pre-tool` is a guardrail, not a sandbox

It reads the command line before it runs, to stop an agent from editing protected paths by mistake. It does not contain a process that wants to get around it. Use OS permissions, containers or branch protection for that.

It follows literal `cd`, `git -C`, `env -C`, existing symlinks, recursive deletes and moves of a parent directory, `find -delete` / `-exec`, and `xargs` (blocked when the file names arrive at run time).

It does not see writes made by:

- interpreters and programs (`python -c`, `node -e`, `make`, scripts, git hooks)
- `eval`, variables and command substitution used as file names (`F=.env; rm $F`), and shell globs that reach hidden paths
- commands it does not model (`rsync`, `tar`, `git clean`, `git checkout .`, editors)
- deleting a directory that only contains names protected at any depth (`rm -rf config` with `config/.env` inside)

- **Agent Skill:** `skills/kolid/SKILL.md`
- **Learnings (Synthetic Scars):** บันทึกบทเรียนที่ `.kolid/learnings/*.md` ด้วยฟิลด์ `touches:`, `Wound:`, `Trap:`, `Reflex:`

## การพัฒนา & ตรวจสอบ (Monorepo)

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm test:invariants
pnpm build:npm      # bundle code-split ESM ลง dist/npm/ (zero non-builtin deps)
pnpm pack:npm       # creates krisada-m-kolid-<version>.tgz
```

[CI](.github/workflows/ci.yml) checks `main` and pull requests. `pnpm test` benchmarks
PreToolUse on the npm bundle after functional tests, with a 40 ms p95 budget.

The [npm release workflow](.github/workflows/release.yml) verifies and smoke-tests the
tarball before publishing it. Run it manually with **dry_run** enabled to test without
publishing. For a tagged release, set `package.json` to a new version, merge to `main`,
then push the matching tag. CI publishes to npmjs.com and attaches the tarball to the
GitHub Release.

Live releases require a [public source repository for npm provenance](https://docs.npmjs.com/generating-provenance-statements/#prerequisites)
and an `npm-release` GitHub environment with an `NPM_TOKEN` secret. Use a granular
npm token with publish access to `@krisada-m/kolid` and permission to bypass 2FA for CI.
Restrict the environment to `main` and release tags, and configure reviewers where available.

## สารบัญเอกสาร

| ไฟล์ | เนื้อหา |
| :--- | :--- |
| `AGENTS.md` | Agent Operating Map และ Architecture Boundaries |
| `GLOSSARY.md` | Ubiquitous Language (นิยามศัพท์กลางของ Kolid) |
| `V1_WIRING_GUIDE.md` | คู่มือการต่อสาย Tickets #2–#6 |
| `docs/SPEC.md` | Final Architecture & Engineering Specification (v0.1 → v1.0) |
| `docs/MULTI_BRANCH_AND_MERGE_SPEC.md` | สเปก + Pseudocode ของ `reconcileWorktree()` และ Pure Custom Git Merge Driver |
| `docs/ALGORITHMS.md` | สรุปอัลกอริทึมทั้งหมดแยกตามเลเยอร์พร้อม Time Complexity |
| `docs/SQLITE_SCHEMA.sql` | สคีมา `node:sqlite` ตัวเต็มสำหรับ `base.db` และ `delta.db` |
| `docs/WORKFLOW_SKILLS.md` | คู่มือจัดทัพสกิลแบบ Zero-Collision (`pstack` + `Osmani` + `Matt Pocock` + `Kolid`) |
| `docs/tickets/v0.1-tracer-bullets.md` | แผน 6 Vertical Tracer-Bullet Tickets พร้อม TDD Acceptance Criteria |
| `docs/adr/0001-node-sqlite-base-delta.md` | ADR-0001: Base Store + Worktree Delta Overlay และ TS Bounded BFS |
| `docs/adr/0002-wasm-only-no-native-addons.md` | ADR-0002: WASM-Only Ingestion และห้ามฝังคอมไพเลอร์ลง repo |
| `docs/adr/0003-pure-ts-policy-and-pragmatic-v01.md` | ADR-0003: Pure TS Policy, Compact MCP Output และ Scope Discipline |
| `kolid.schema.json` | Strict JSON Schema สำหรับไฟล์ `kolid.json` |
| `kolid.example.json` | ตัวอย่างไฟล์ตั้งค่า `kolid.json` สำหรับโปรเจกต์ TS + Rust + SQL + JSON |
