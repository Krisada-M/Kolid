# Kolid — Zero-Collision Skill Stack (`pstack` + `Osmani` + `Matt Pocock`)

เพื่อป้องกันปัญหา Skill Collision และ Context Rot (โหลดเกิน 3 สกิลพร้อมกันแล้วคะแนนตก) Kolid ใช้สูตร **1 Core Workflow + Surgical Gates**:

| แหล่งที่มา | เปิดใช้ | ปิด / ห้ามเปิดซ้อน | บทบาทในงานจริง |
| :--- | :--- | :--- | :--- |
| **`pstack` (แกนหลัก)** | `poteto-mode`, `/how`, `/swarm`, `/correct`, `/reflect` | — | สืบโค้ดจริง, รันงานขนานหลาย worktree, ถอดบทเรียนลง `.kolid/learnings/` |
| **`Osmani` (ด่านตรวจ)** | Anti-Rationalization Rules, `/review` (5-axis) | ปิด `using-agent-skills`, `/spec`, `/plan`, `/build` | กันเอเจนต์แถข้ามเทสต์ และรีวิว 5 แกนก่อน merge |
| **`Matt Pocock` (วางแผน)** | Vertical Tracer Bullets + TDD Seams (`/grill-me` เฉพาะตอนโจทย์เบลอ) | ปิด `/code-review`, `/implement-spec` | หั่นงานเป็น Vertical Tickets ไม่สร้างแบบแนวนอน |
| **`Kolid` (Ground Truth)** | 5 Stateless MCP Tools + 3 Lifecycle Hooks | — | ป้อนข้อเท็จจริงแทน `grep`, แชร์ `base.db` ข้าม `/swarm`, บังคับ SARIF Ratchet |

## กฎการใช้ `/swarm` คู่กับ Kolid
1. ห้ามมอบหมายให้ 2 worktrees แก้ไฟล์แกนกลางเดียวกันพร้อมกัน (เช็ค overlap ด้วย `kolid_impact` ก่อนแตกงาน)
2. แต่ละ worktree ใน `/swarm` ใช้ `base.db` ร่วมกันแบบ read-only และเขียนลง `delta.db` ของตัวเองเมื่อ reconcile (ก่อนทุก MCP tool call)
3. เมื่อ `/swarm` ปิด worktree ให้ `WorktreeRemove` hook ลบ `delta.db` ทิ้งอัตโนมัติ
