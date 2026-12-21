# Multi-Branch Incremental Reconcile & Pure SARIF Merge Driver Spec

---

## ส่วนที่ 1: อัลกอริทึม Incremental Reconcile (`packages/store/src/reconcile.ts`)

### 1.1 Invariants
* **O(changed) เสมอ:** ใช้ `git diff --name-status -z <baseSha>` ผนวก `git ls-files --others --exclude-standard -z` แทนการเดิน `fs.readdir` ทั้งรีโป
* **Disk เป็น Source of Truth:** รองรับ committed diff, staged, unstaged และ `git stash` โดยยึด `content_hash` (XXH3-64) บนดิสก์
* **Revert-to-Base = Zero Parse:** ถ้าไฟล์กลับไปตรงกับ `baseSha` ลบออกจาก `delta.db` + `tombstones` ทันทีเพื่อคืนสิทธิ์ให้ Base Store
* **Parse นอก Transaction, Commit ด้วย `BEGIN IMMEDIATE`:** งาน CPU-bound (`web-tree-sitter` WASM) รันก่อนเปิด write lock และเรียก `tree.delete()` ใน `finally` เสมอ
* **งบเวลาเป้าหมาย:** Fast-path `< 5 ms`, สลับ branch ต่างกัน <= 20 ไฟล์ `< 50 ms`

### 1.2 ตารางตัดสินใจ 4 กรณี (Reconciliation Matrix)

ให้ `B` = `base.db` (`path -> baseHash`), `D` = `delta_files` (`path -> DeltaFileMeta`), `candidates = gitDiff(baseSha) U untrackedFiles U keys(D)`

| กรณี | สถานะบนดิสก์ | อยู่ใน `B`? | เทียบ Hash | การกระทำ (Action) |
| :--- | :--- | :---: | :--- | :--- |
| **1. Deleted** | ไม่มีบนดิสก์ | ใช่ | — | ลบ `delta.nodes/edges`, ใส่ `tombstone('deleted')`, อัปเดต `delta_files('deleted')` |
| **1b. Vanished** | ไม่มีบนดิสก์ | ไม่ใช่ | — | ลบออกจาก `delta.nodes/edges`, `tombstones`, `delta_files` ทั้งหมด |
| **2. Reverted to Base** | มีบนดิสก์ | ใช่ | `diskHash === B[path]` | **Zero-Parse Cleanup:** ลบออกจาก `delta.nodes/edges`, `tombstones`, `delta_files` |
| **3. Fresh in Delta** | มีบนดิสก์ | ใช่/ไม่ใช่ | `(mtime, size)` ตรง หรือ `diskHash === D[path].hash` | **Skip (No-Op)** |
| **4. Dirty / Changed** | มีบนดิสก์ | ใช่/ไม่ใช่ | ต่างจากทั้ง `B` และ `D` | Parse ด้วย WASM (+ Boundary Extractor), ใส่ `tombstone('modified')` (ถ้าอยู่ใน `B`), แทนที่ `delta.nodes/edges`, retry `unresolved_refs` ที่ตรง `name_tail` และ module (external ref ไม่ถูกเชื่อม) |

### 1.3 Pseudocode: `reconcileWorktree()`

```ts
interface ReconcileOptions {
  worktreeRoot: string;
  defaultBaseRef: string;      // e.g. "origin/main"
  explicitBaseSha?: string;    // ใช้ใน CI shallow clone (GITHUB_BASE_REF)
  maxFileBytes?: number;       // default 2 MiB
}

async function reconcileWorktree(opts: ReconcileOptions): Promise<ReconcileReport> {
  const startMs = performance.now();
  const root = await fs.realpath(opts.worktreeRoot);

  const headSha = await gitRevParse(root, "HEAD");
  const isShallow = await gitIsShallow(root);
  const targetMergeBase = opts.explicitBaseSha
    ?? (isShallow ? headSha : await gitMergeBase(root, "HEAD", opts.defaultBaseRef));

  const selectedBase = await selectNearestBaseSnapshot(root, headSha, targetMergeBase);
  const deltaDb = openDeltaDb(root, { timeout: 5000, wal: true });
  const baseDb = openReadOnlyBaseDb(selectedBase.path); // ?mode=ro (no immutable=1)

  try {
    const meta = readGraphMeta(deltaDb);
    const baseSwitched = meta.base_sha !== selectedBase.sha;

    const [diffPaths, untrackedPaths] = await Promise.all([
      gitDiffWorkingTreePaths(root, selectedBase.sha),
      gitUntrackedPaths(root),
    ]);

    const deltaMap = loadDeltaFilesMap(deltaDb);
    const candidatePaths = new Set<string>([
      ...diffPaths,
      ...untrackedPaths,
      ...deltaMap.keys(),
    ]);

    if (!baseSwitched && candidatePaths.size === 0 && meta.head_sha === headSha) {
      return { status: "fresh", durationMs: performance.now() - startMs, parsed: 0 };
    }

    const baseHashMap = loadBaseHashesSubset(baseDb, candidatePaths);
    const toDeleteFromDelta: string[] = [];
    const toMarkDeletedInBase: string[] = [];
    const toParse: ParseQueueItem[] = [];

    for (const relPath of candidatePaths) {
      const normalized = toCanonicalPosixPath(relPath);
      const absPath = path.resolve(root, normalized);
      if (!isSafeInsideWorktree(root, absPath)) continue;

      const stat = await lstatOrNull(absPath);
      const baseHash = baseHashMap.get(normalized);
      const deltaMeta = deltaMap.get(normalized);

      if (!stat || !stat.isFile()) {
        if (baseHash !== undefined) {
          if (deltaMeta?.status !== "deleted") toMarkDeletedInBase.push(normalized);
        } else if (deltaMeta !== undefined) {
          toDeleteFromDelta.push(normalized);
        }
        continue;
      }

      if (stat.size > (opts.maxFileBytes ?? 2 * 1024 * 1024)) continue;

      if (
        !baseSwitched &&
        deltaMeta &&
        deltaMeta.status !== "deleted" &&
        deltaMeta.mtime_ms === Math.trunc(stat.mtimeMs) &&
        deltaMeta.size_bytes === stat.size
      ) {
        continue;
      }

      const contentBuf = await fs.readFile(absPath);
      if (isBinaryBuffer(contentBuf)) continue;
      const diskHash = xxh3Hex(contentBuf);

      if (baseHash !== undefined && diskHash === baseHash) {
        if (deltaMeta !== undefined) toDeleteFromDelta.push(normalized);
        continue;
      }

      if (deltaMeta && deltaMeta.status !== "deleted" && deltaMeta.content_hash === diskHash) {
        continue;
      }

      toParse.push({ path: normalized, absPath, stat, diskHash, inBase: baseHash !== undefined });
    }

    // Parse outside SQLite write transaction (tree.delete() inside finally)
    const parsedPayloads = await mapWithConcurrency(
      toParse,
      Math.min(4, os.cpus().length),
      (item) => extractFileWithDomainProvider(item)
    );

    const nowMs = Date.now();
    deltaDb.exec("BEGIN IMMEDIATE;");
    try {
      for (const relPath of toDeleteFromDelta) {
        deleteDeltaFileArtifacts(deltaDb, relPath);
        deltaDb.prepare("DELETE FROM tombstones WHERE relative_path = ?").run(relPath);
        deltaDb.prepare("DELETE FROM delta_files WHERE relative_path = ?").run(relPath);
      }

      for (const relPath of toMarkDeletedInBase) {
        deleteDeltaFileArtifacts(deltaDb, relPath);
        deltaDb.prepare(
          "INSERT OR REPLACE INTO tombstones(relative_path, reason, updated_at_ms) VALUES (?, 'deleted', ?)"
        ).run(relPath, nowMs);
        deltaDb.prepare(
          "INSERT OR REPLACE INTO delta_files(relative_path, status, content_hash, mtime_ms, size_bytes, updated_at_ms) VALUES (?, 'deleted', NULL, NULL, NULL, ?)"
        ).run(relPath, nowMs);
      }

      for (const p of parsedPayloads) {
        deleteDeltaFileArtifacts(deltaDb, p.relativePath);
        const fileId = upsertDeltaFileRecord(deltaDb, p, nowMs);
        insertNodesAndEdges(deltaDb, fileId, p.nodes, p.edges);
        retryUnresolvedRefsByNameTail(baseDb, deltaDb, p.nodes);

        if (p.inBase) {
          deltaDb.prepare(
            "INSERT OR REPLACE INTO tombstones(relative_path, reason, updated_at_ms) VALUES (?, 'modified', ?)"
          ).run(p.relativePath, nowMs);
        } else {
          deltaDb.prepare("DELETE FROM tombstones WHERE relative_path = ?").run(p.relativePath);
        }

        deltaDb.prepare(
          `INSERT OR REPLACE INTO delta_files(relative_path, status, content_hash, mtime_ms, size_bytes, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?)`
        ).run(p.relativePath, p.inBase ? "modified" : "added", p.contentHash, p.mtimeMs, p.sizeBytes, nowMs);
      }

      upsertGraphMeta(deltaDb, "base_sha", selectedBase.sha);
      upsertGraphMeta(deltaDb, "head_sha", headSha);
      upsertGraphMeta(deltaDb, "last_reconcile_ms", String(nowMs));
      deltaDb.exec("COMMIT;");
    } catch (err) {
      deltaDb.exec("ROLLBACK;");
      throw err;
    }

    return {
      status: "reconciled",
      baseSha: selectedBase.sha,
      headSha,
      reverted: toDeleteFromDelta.length,
      deleted: toMarkDeletedInBase.length,
      parsed: parsedPayloads.length,
      durationMs: performance.now() - startMs,
    };
  } finally {
    baseDb.close();
    deltaDb.close();
  }
}
```

---

## ส่วนที่ 2: Pure Custom Git Merge Driver สำหรับ `.kolid/baseline.sarif` (`packages/sarif/src/merge-driver.ts`)

### 2.1 การลงทะเบียนกับ Git
* `.gitattributes`: `.kolid/baseline.sarif merge=kolid-sarif`
* `.git/config`:
  ```ini
  [merge "kolid-sarif"]
      name = Kolid Pure One-Way Ratchet SARIF Merge Driver
      driver = kolid baseline merge %O %A %B %P
  ```

### 2.2 Pure 3-Way Set Intersection Semantics (ไม่พึ่งไฟล์ manifest ภายนอกระหว่าง merge)

Composite Key: `Key(r) = toolName :: ruleId :: partialFingerprints["kolid/v1"]`

| `k in O` | `k in A` | `k in B` | การตัดสินใจ |
| :---: | :---: | :---: | :--- |
| 1 | 1 | 1 | **KEEP** (อัปเดต location จากฝั่งที่เปลี่ยนเทียบกับ `O`) |
| 1 | 0 | 1 | **DROP** (One-Way Ratchet: แก้หายแล้วใน `A`) |
| 1 | 1 | 0 | **DROP** (One-Way Ratchet: แก้หายแล้วใน `B`) |
| 1 | 0 | 0 | **DROP** |
| 0 | 1 / 0 | 0 / 1 | **CONFLICT (Exit 1)** — มีการเพิ่มหนี้ใหม่เข้า baseline ต้องให้มนุษย์ตรวจและอนุมัติผ่าน CI/waiver หลัง merge |

### 2.3 Deterministic Serialization & Server-Side Fallback
1. เรียง `runs` ตาม `tool.driver.name`, เรียง `results` ตาม `(ruleId, primaryUri, fingerprint)`
2. ลบ timestamp/workingDirectory ที่เปลี่ยนตามเครื่อง
3. เขียนไฟล์ temp แล้ว `fs.rename` ทับ `%A` แบบ atomic
4. **GitHub/GitLab Web UI:** เนื่องจาก custom merge driver ไม่รันบน Web UI ให้รัน `kolid baseline verify --base origin/main` ใน CI เพื่อบังคับซ้ำว่า PR ไม่คืนชีพหนี้เก่าและไม่แอบเพิ่มรายการใหม่
