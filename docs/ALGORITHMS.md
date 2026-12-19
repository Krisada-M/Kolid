# Kolid — Algorithms & Complexity Reference

| เลเยอร์ / แพ็กเกจ | อัลกอริทึมหลัก | แก้ปัญหาอะไร | Time Complexity | เฟส |
| :--- | :--- | :--- | :--- | :---: |
| `packages/store` | 4-Case Incremental Reconcile + 2-Stage Skip | สลับ Branch / Worktree โดยไม่ re-index ทั้งรีโป | $O(k)$ เมื่อ $k$ = ไฟล์ที่เปลี่ยน | v0.1 |
| `packages/store` | Nearest-Ancestor DAG Selection + LRU | หา `base-<sha>.db` ที่ใกล้ที่สุดเมื่อ branch ยังไม่ rebase | $O(\text{candidates})$ | v0.1 |
| `packages/store` | `name_tail` Unresolved Refs Retry | แก้จุดบอด incremental sync เมื่อไฟล์เป้าหมายถูกเพิ่มทีหลัง | $O(\text{matching refs})$ | v0.1 |
| `packages/analyze` | TypeScript Bounded Multi-Hop Reverse BFS | คำนวณ Blast Radius ข้าม TS/Rust <-> SQL <-> JSON (ไม่ใช้ Cross-DB Recursive CTE) | $O(V_{\text{local}} + E_{\text{local}})$ | v0.1 |
| `packages/analyze` | Tombstone Set-Difference Overlay (`Set<string>`) | กรองโหนด/edge ที่ถูกบังใน `base.db` ด้วย RAM Set | $O(\text{result})$ | v0.1 |
| `packages/analyze` | Tarjan's SCC / 3-Color DFS | ตรวจ Circular Dependency (Architectural Fitness Gate) | $O(V + E)$ | v0.1 |
| `packages/analyze` | Monorepo Scope-Balanced Ranking + FTS5 BM25 | ค้นหาสัญลักษณ์โดยไม่ให้แพ็กเกจใหญ่กลบแพ็กเกจเล็ก | $O(\text{postings})$ | v0.1 |
| `packages/sarif` | Context-Anchored Fingerprinting (`kolid/v1`) | ผูก ID ของบั๊กให้ทนต่อการเลื่อนบรรทัด | $O(1)$ ต่อ finding | v0.1 |
| `packages/ingest` | Interval-Containment Sweep-Line | สร้าง `calls(A, B)` edge จาก SCIP `enclosing_range` + occurrences | $O(n \log n)$ ต่อไฟล์ | v0.2 |
| `packages/sarif` | Pure 3-Way Set-Intersection Merge ($O \cap A \cap B$) | Merge `.kolid/baseline.sarif` แบบ One-Way Ratchet | $O(|O| + |A| + |B|)$ | v0.2 |
| `packages/analyze` | Sliding-Window Temporal Co-Change & Hotspot Mining | หา hidden dependency จาก Git history (กรอง bulk commit `files > 50`) | $O(C \cdot m^2)$ | v0.2 |

## ทำไมต้องใช้ TypeScript Bounded BFS แทน Cross-DB Recursive CTE?
การเขียน `WITH RECURSIVE ... UNION ALL` ข้าม 2 database (`ATTACH DATABASE`) พร้อมเงื่อนไข `WHERE relative_path NOT IN (SELECT ... FROM delta.tombstones)` ทำให้ SQLite query planner ทิ้ง index และสร้าง temp B-tree ทุก hop จน latency พุ่งเป็นหลักวินาที การโหลด `tombstones` เป็น `Set<string>` ใน RAM แล้วเดิน BFS ทีละ hop ด้วย prepared statement แยก 2 DB ทำให้คุม `visited` guard, `maxDepth`, `maxNodes` และ latency `< 50 ms` ได้แน่นอนกว่า
