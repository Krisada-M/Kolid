# Kolid — Project Documentation Pack (v0.1 → v1.0)

> **Mission:** ยุบสคริปต์ 4 เครื่องมือ (`codegraph` + `gitnexus` + `cgc` + `graft`) และ KSD v1 (`ksd-engineering` + `ksd-intelligence`) ให้เหลือ **Deterministic Engineering Control Plane ตัวเดียว** บน Clean-Room Monorepo (Node.js 22.5+ / `node:sqlite` + WASM) ที่รองรับ **TypeScript, Rust, SQL, JSON** แบบไม่เพี้ยนตอนสลับ branch/worktree

## สารบัญเอกสารในแพ็กนี้

| ไฟล์ | เนื้อหา |
| :--- | :--- |
| `AGENTS.md` | Agent Operating Map (~65 บรรทัด) สำหรับวางที่ root ของ repo |
| `GLOSSARY.md` | Ubiquitous Language (นิยามศัพท์กลางของ Kolid ที่ห้ามใช้ปนกัน) |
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

## จุดเริ่มต้นแนะนำ (48 ชั่วโมงแรก)

1. สร้าง Clean-Room Monorepo ใหม่แล้ววาง `AGENTS.md`, `GLOSSARY.md`, `docs/` และ `kolid.schema.json` ลงที่ root
2. เริ่มทำ **Ticket #1** ใน `docs/tickets/v0.1-tracer-bullets.md` ด้วย TDD (Red → Green → Refactor)
3. Dogfood `kolid hook` และ `kolid check --ratchet` กับตัว repo `kolid` เองทันทีที่จบ Ticket #2
