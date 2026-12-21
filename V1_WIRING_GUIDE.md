# Kolid V1 — Complete Wiring Guide (Zero Overwrite of Ticket #1)

ZIP นี้ (`kolid-v1.zip`) รวมเอกสารครบชุด + โค้ดและเทสต์ของ **Tickets #2 -> #6** ที่ผ่านการ audit และแก้บั๊ก P0/P1/High เรียบร้อยแล้ว โดย **ไม่เขียนทับไฟล์ Ticket #1** ที่นายคอมไพล์เขียวไว้แล้ว (`package.json`, `pnpm-workspace.yaml`, `packages/kernel/src/index.ts`, `packages/harness/src/index.ts`, `packages/cli/src/index.ts`, `packages/cli/src/commands/hook.ts`)

## ขั้นตอนต่อสายครั้งเดียวจบ (ให้ Agent บนเครื่องทำตามนี้ได้เลย)

1. **แตกไฟล์ลง root ของโปรเจกต์ `kolid/`:**
   ```fish
   unzip -o kolid-v1.zip
   ```
2. **อัปเดต `pnpm-workspace.yaml`:** ให้ครอบคลุมทั้ง `packages/*` และ `packs/*`
3. **อัปเดต `packages/kernel/package.json`:** เพิ่ม subpath export `"./graph-types"`:
   ```json
   "exports": {
     ".": { "types": "./dist/index.d.ts", "default": "./dist/index.js" },
     "./graph-types": { "types": "./dist/graph-types.d.ts", "default": "./dist/graph-types.js" }
   }
   ```
4. **อัปเดต `packages/harness/src/index.ts`:** export `evaluateStopHook` (`./stop-hook.js`), `evaluatePostToolHook` (`./post-tool-hook.js`), และ `runWorktreeRemoveHook` (`./worktree-remove-hook.js`)
5. **อัปเดต `packages/cli/package.json` และ `packages/cli/tsconfig.json`:**
   - เพิ่ม dependencies: `@kolid/sarif`, `@kolid/store`, `@kolid/ingest`, `@kolid/analyze`, `@kolid/mcp`, `@kolid/pack-ts`, `@kolid/pack-sql`, `@kolid/pack-json`, `@kolid/pack-rust` (`"workspace:*"`)
   - เพิ่ม `references` ให้ครบใน `packages/cli/tsconfig.json`
6. **อัปเดต `packages/cli/src/index.ts` (คง Lazy Dynamic `import()` ทุก subcommand เพื่อรักษา `PreToolUse` < 40 ms):**
   - `index` -> `await import("./commands/index-cmd.js")`
   - `impact` / `diff` / `status` / `mcp` -> `await import("./commands/query-cmds.js")`
   - `check` -> `await import("./commands/check.js")`
   - `baseline` -> `await import("./commands/baseline.js")`
7. **อัปเดต `packages/cli/src/commands/hook.ts`:**
   - `stop` -> dynamic import `evaluateStopHook` + `runCheckCommand`
   - `post-tool` -> dynamic import `evaluatePostToolHook`
   - `worktree-remove` -> dynamic import `runWorktreeRemoveHook`
8. **อัปเดต root `package.json`:** เพิ่มทุกแพ็กเกจ (`packages/*` และ `packs/*`) ลงในคำสั่ง `tsc -b`
9. **รันตรวจทั้งหมดบนเครื่อง:**
   ```fish
   pnpm install
   pnpm typecheck && pnpm test && pnpm test:invariants
   ```

## ส่วนเสริม Production-Grade (v1.0) ที่รวมอยู่ในแพ็กนี้แล้ว
- `packages/harness/src/index.ts`: เพิ่ม export จาก `./user-prompt-hook.js`, `./learnings.js`, และ `./git-merge-setup.js`
- `packages/cli/src/commands/query-cmds.ts`: รองรับทั้ง `kolid mcp` (stdio) และสามารถเพิ่ม `--http [port]` เรียก `startStatelessMcpHttpServer` จาก `@kolid/mcp` เพื่อแชร์ 1 server ข้าม `/swarm` worktrees
- `skills/kolid/SKILL.md`: พร้อมติดตั้งให้ Claude Code / `pstack` ใช้งานแบบ Progressive Disclosure
- `.github/workflows/ci.yml`: CI runs `typecheck`, tests, and invariants.
- `.github/workflows/release.yml`: verifies, packs, and publishes tagged npm releases.
