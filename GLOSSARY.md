# Kolid — Ubiquitous Language (Glossary)

เอกสารนี้กำหนดคำศัพท์กลางของ Kolid ทุกไฟล์โค้ด สเปก เทสต์ และ ADR ต้องใช้คำเดียวกันอย่างเคร่งครัดเพื่อไม่ให้เกิดความกำกวมระหว่างคนและ AI Agent

| คำศัพท์ (Canonical Term) | ห้ามใช้คำอื่นปน | นิยามที่ชัดเจนใน Kolid |
| :--- | :--- | :--- |
| **Base Store** | snapshot, main cache | ไฟล์ SQLite แบบ read-only (`base-<sha>.db`) ที่ผูกกับ Git commit SHA แชร์ร่วมกันทุก worktree เปิดด้วย `?mode=ro` (ห้ามใช้ `immutable=1`) |
| **Delta Overlay** | local db, diff cache | ไฟล์ SQLite แบบ WAL (`worktrees/wt-<hash>/delta.db`) แยกตาม worktree เก็บเฉพาะไฟล์ที่ต่างจาก Base Store บนดิสก์ (committed, staged, unstaged, untracked) |
| **Tombstone** | mask, shadow entry | รายการ `relative_path` ในตาราง `delta.tombstones` ใช้บังโหนดและเส้นเชื่อมเดิมของไฟล์นั้นใน Base Store เมื่อไฟล์ถูกแก้ไขหรือลบ |
| **Provenance** | source type, reliability | แหล่งที่มาของ edge ในกราฟ ได้แก่ `scip_exact`, `ast_syntax`, `cross_boundary_exact`, `cross_boundary_inferred`, `git_cochange` — ห้ามตัดทิ้งก่อนถึง MCP |
| **Ratchet** | baseline filter, suppress list | กลไก SARIF 2.1.0 ที่อนุญาตหนี้เก่า (`unchanged`), บล็อกหนี้ใหม่ (`new`), และหด `.kolid/baseline.sarif` ลงอัตโนมัติเมื่อหนี้เก่าถูกแก้หาย (`absent`) |
| **DomainProvider** | language plugin, parser adapter | อินเทอร์เฟซกลางใน `packages/kernel` ที่แต่ละโดเมน (`ts`, `rust`, `sql`, `json`) นำไป implement เพื่อไม่ให้ Core รู้จักภาษาใดโดยตรง |
| **Lazy-Engine Boundary** | fast path split | ขอบเขตการ import ที่ห้าม read path (`hook`, `status`, `store`) โหลด `packages/ingest` หรือ WASM เพื่อให้ `PreToolUse` จบใน `< 40 ms` |
| **Synthetic Scar** | memory note, tip | บทเรียนจากความผิดพลาดจริงใน `.kolid/learnings/` โครงสร้าง `Wound / Trap / Reflex` ที่ผูกกับ `symbol_uri` เพื่อเตือนเฉพาะตอนเอเจนต์แตะจุดเสี่ยงเดิม |
| **Honest Uncertainty** | fallback mode | สัญญาว่าเมื่อ resolve ไม่ได้หรือเจอ dynamic boundary ระบบต้องคืน `risk: "UNKNOWN"` หรือ `NoConfidentMatch` เสมอ ห้ามเดาเงียบๆ |
| **Tracer Bullet** | vertical slice, spike | Ticket ที่ตัดผ่านทุกชั้นตั้งแต่ CLI/Hook ลงถึง SQLite/WASM และมี TDD seam จริง จบ 1 ใบ = รันใช้งานได้จริง 1 เส้น |
