import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_BIN = path.join(REPO_ROOT, "packages/cli/dist/bin.js");

function runPreToolHook(payload: unknown, cwd = REPO_ROOT, projectDir = "") {
  const input = typeof payload === "string" ? payload : JSON.stringify(payload);
  return spawnSync(process.execPath, [CLI_BIN, "hook", "pre-tool"], {
    cwd,
    env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir },
    input,
    encoding: "utf8",
    timeout: 5000,
  });
}

describe("kolid hook pre-tool", () => {
  const blockedFileEdits = [
    ".env",
    ".env.local",
    ".env.production",
    "apps/api/.env",
    "./.env.secret",
    ".kolid/baseline.sarif",
    "src/../.kolid/baseline.sarif",
    ".github/workflows/ci.yml",
    ".github/workflows/nested/deploy.yml",
    ".claude/settings.json",
    ".claude/settings.local.json",
    ".claude/hooks/pre-tool.sh",
    ".git/hooks/pre-commit",
    ".husky/pre-commit",
  ];

  for (const filePath of blockedFileEdits) {
    it(`blocks Edit targeting protected path: ${filePath}`, () => {
      const res = runPreToolHook({
        tool_name: "Edit",
        tool_input: { file_path: filePath },
        cwd: REPO_ROOT,
      });
      assert.equal(res.status, 2, `Expected exit 2 for ${filePath}, got ${res.status} (${res.stderr})`);
    });
  }

  const blockedBashCommands = [
    "echo SECRET=1 > .env",
    "echo SECRET=1 >> .env.local",
    "rm -rf .github/workflows/ci.yml",
    "sed -i 's/a/b/' .kolid/baseline.sarif",
    "cp evil.json .claude/settings.json",
    "mv .claude/settings.local.json /tmp/bak",
    "cat payload | tee .kolid/baseline.sarif",
    'FOO=1 sh -c "truncate -s 0 .env.production"',
    `bash -c 'printf x > ".github/workflows/release.yml"'`,
    'touch ".claude/hooks/bypass.sh"',
    "rm -f foo/../.env",
    `echo nope > ${path.join(REPO_ROOT, ".env")}`,
    "cp .env.example .env.local",
  ];

  for (const command of blockedBashCommands) {
    it(`blocks Bash command mutating protected path: ${command}`, () => {
      const res = runPreToolHook({
        tool_name: "Bash",
        tool_input: { command },
        cwd: REPO_ROOT,
      });
      assert.equal(res.status, 2, `Expected exit 2 for "${command}", got ${res.status} (${res.stderr})`);
    });
  }

  const allowedPayloads = [
    { tool_name: "Edit", tool_input: { file_path: "src/index.ts" } },
    { tool_name: "Bash", tool_input: { command: "ls -la" } },
    { tool_name: "Bash", tool_input: { command: "git status" } },
    { tool_name: "Bash", tool_input: { command: 'echo ".env"' } },
    { tool_name: "Bash", tool_input: { command: "cat .kolid/baseline.sarif" } },
    { tool_name: "Bash", tool_input: { command: "grep -n on .github/workflows/ci.yml" } },
    { tool_name: "Bash", tool_input: { command: "cp .env.example src/sample.txt" } },
  ];

  for (const payload of allowedPayloads) {
    it(`allows safe invocation: ${JSON.stringify(payload)}`, () => {
      const res = runPreToolHook({ ...payload, cwd: REPO_ROOT });
      assert.equal(res.status, 0, `Expected exit 0 for ${JSON.stringify(payload)}, got ${res.status} (${res.stderr})`);
    });
  }

  it("fails closed (exit 2) on malformed JSON stdin", () => {
    const res = runPreToolHook("{not-valid-json");
    assert.equal(res.status, 2, `Expected exit 2 on malformed JSON, got ${res.status}`);
  });

  it("matches protected paths and loads kolid.json from the repo root when cwd is a subdirectory", (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "kolid-hook-subdir-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const sub = path.join(root, "src");
    mkdirSync(path.join(root, ".git"));
    mkdirSync(sub);
    writeFileSync(path.join(root, "kolid.json"), JSON.stringify({ protectedPaths: ["secrets/**"] }));
    const run = (tool_name: string, tool_input: Record<string, string>) =>
      runPreToolHook({ tool_name, tool_input, cwd: sub }, sub);

    for (const filePath of [
      path.join(root, ".github/workflows/x.yml"),
      "../.github/workflows/x.yml",
      path.join(root, "secrets/key.pem"),
      "../secrets/key.pem",
    ]) {
      const res = run("Edit", { file_path: filePath });
      assert.equal(res.status, 2, `Expected block for ${filePath} (${res.stderr})`);
    }
    const bash = run("Bash", { command: `echo x > ${path.join(root, ".github/workflows/x.yml")}` });
    assert.equal(bash.status, 2, bash.stderr);
    const allowed = run("Edit", { file_path: path.join(sub, "index.ts") });
    assert.equal(allowed.status, 0, allowed.stderr);
  });

  it("matches every repo root above the target and CLAUDE_PROJECT_DIR, merging their rules", (t) => {
    const tmp = mkdtempSync(path.join(tmpdir(), "kolid-hook-roots-"));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const at = (...parts: string[]) => path.join(tmp, ...parts);
    const rules = (dir: string, ...protectedPaths: string[]) =>
      writeFileSync(path.join(dir, "kolid.json"), JSON.stringify({ protectedPaths }));
    // A repo with a submodule, a stray `.git` under src/, and a project without any `.git`.
    mkdirSync(at("repo/.git"), { recursive: true });
    mkdirSync(at("repo/src/.git"), { recursive: true });
    mkdirSync(at("repo/sub"), { recursive: true });
    writeFileSync(at("repo/sub/.git"), "gitdir: ../.git/modules/sub\n");
    mkdirSync(at("plain"));
    mkdirSync(at("elsewhere"));
    rules(at("repo"), "secrets/**", "sub/locked/**", "src/keys/**");
    rules(at("repo/sub"), "generated/**");
    rules(at("plain"), "vault/**");

    const edit = (file: string, cwd: string, projectDir?: string) =>
      runPreToolHook({ tool_name: "Edit", tool_input: { file_path: file }, cwd }, cwd, projectDir);
    const blocked: Array<[string, string, string, string?]> = [
      ["cwd outside the repo", at("repo/.github/workflows/x.yml"), at("elsewhere")],
      ["cwd outside the repo, repo rule", at("repo/secrets/key"), at("elsewhere")],
      ["submodule cwd, superproject path", at("repo/.github/workflows/x.yml"), at("repo/sub")],
      ["submodule cwd, superproject rule", at("repo/sub/locked/a"), at("repo/sub")],
      ["submodule rule from the superproject", at("repo/sub/generated/a"), at("repo")],
      ["stray .git cwd, repo path", at("repo/.github/workflows/x.yml"), at("repo/src")],
      ["stray .git cwd, repo rule", "keys/id", at("repo/src")],
      ["CLAUDE_PROJECT_DIR without .git", at("plain/vault/a"), at("elsewhere"), at("plain")],
      ["CLAUDE_PROJECT_DIR defaults", at("plain/.github/workflows/x.yml"), at("elsewhere"), at("plain")],
    ];
    for (const [name, file, cwd, projectDir] of blocked) {
      const res = edit(file, cwd, projectDir);
      assert.equal(res.status, 2, `Expected block: ${name} (${res.stderr})`);
    }
    for (const file of [at("repo/src/index.ts"), at("plain/vault/a"), at("elsewhere/a.txt")]) {
      const res = edit(file, at("elsewhere"));
      assert.equal(res.status, 0, `Expected allow: ${file} (${res.stderr})`);
    }

    // Two broken configs must not deadlock: each one stays repairable on its own.
    writeFileSync(at("repo/kolid.json"), "{ invalid");
    writeFileSync(at("repo/sub/kolid.json"), "{ invalid");
    for (const file of [at("repo/kolid.json"), at("repo/sub/kolid.json")]) {
      const res = edit(file, at("repo/sub"));
      assert.equal(res.status, 0, `Expected repair allowed: ${file} (${res.stderr})`);
    }
    assert.equal(edit(at("repo/sub/a.ts"), at("repo/sub")).status, 2);
  });

  it("follows literal `cd` across segments and subshells, and fails closed on a dynamic one", (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "kolid-hook-cd-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(path.join(root, ".git"));
    const run = (command: string) => runPreToolHook({ tool_name: "Bash", tool_input: { command }, cwd: root }, root);

    for (const command of [
      "cd .github && rm workflows/x.yml",
      "cd .github; rm workflows/x.yml",
      "cd .github\nrm workflows/x.yml",
      "cd .github &&\n rm workflows/x.yml",
      "cd -P -- .github && echo > workflows/x.yml",
      "cd .github && cd workflows && rm x.yml",
      "(cd .github && rm workflows/x.yml)",
      "{ cd .github; rm workflows/x.yml; }",
      "if true; then cd .github; rm workflows/x.yml; fi",
      "pushd .github && rm workflows/x.yml",
      "bash -c 'cd .github && rm workflows/x.yml'",
      "cd .github && bash -c 'rm workflows/x.yml'",
      // The `cd` may fail or be skipped, so the earlier directory still counts.
      "cd missing; rm .github/workflows/x.yml",
      "true || cd /tmp && rm .github/workflows/x.yml",
      "cd /tmp | rm .github/workflows/x.yml",
      // Dynamic targets: no later relative mutation is safe.
      'cd "$DIR" && rm notes.txt',
      "cd $(mktemp -d) && touch notes.txt",
      "cd - && rm notes.txt",
      "popd; rm notes.txt",
      'cd "$DIR"; cd sub && rm notes.txt',
      'cd "$DIR" && bash -c "rm notes.txt"',
      // Heredoc bodies are still checked: a shell may be reading them.
      "bash <<EOF\ncd .github && rm workflows/x.yml\nEOF",
      "cat <<-EOF\n\tdon't\n\tEOF\nrm .env",
    ]) {
      const res = run(command);
      assert.equal(res.status, 2, `Expected block: ${JSON.stringify(command)} (${res.stderr})`);
    }

    for (const command of [
      "cd src && rm .github/workflows/x.yml",
      "(cd .github && ls) && rm workflows/x.yml",
      "cd src && echo ok > out.txt",
      'cd "$DIR" && ls -la',
      'cd "$DIR" && rm /tmp/scratch/notes.txt',
      'cd "$DIR" && cd /tmp/scratch && rm notes.txt',
      '(cd "$DIR" && ls); rm notes.txt',
      `${"cd a; cd b; ".repeat(30)}ls`,
      // A `cd` inside a heredoc body does not move this shell.
      `cat > deploy.sh <<'EOF'\ncd "$DIR"\nEOF\nchmod +x deploy.sh`,
    ]) {
      const res = run(command);
      assert.equal(res.status, 0, `Expected allow: ${JSON.stringify(command)} (${res.stderr})`);
    }
  });

  it("resolves targets from `git -C` and `env -C`, and fails closed on a dynamic directory", (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "kolid-hook-chdir-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(path.join(root, ".git"));
    const run = (command: string) => runPreToolHook({ tool_name: "Bash", tool_input: { command }, cwd: root }, root);

    for (const command of [
      "git -C .github rm workflows/x.yml",
      "git -C .github -C workflows rm x.yml",
      "git -c core.pager=cat --no-pager -C .github mv workflows/x.yml /tmp/x",
      "git --git-dir .git --work-tree . rm .github/workflows/x.yml",
      "git -C .github checkout -- workflows/x.yml",
      "cd .github && git -C workflows restore x.yml",
      "env -C .github rm workflows/x.yml",
      "env --chdir=.github rm workflows/x.yml",
      "env --chdir .github bash -c 'rm workflows/x.yml'",
      "env -iC.github rm workflows/x.yml",
      'git -C "$DIR" rm notes.txt',
      'env -C "$DIR" touch notes.txt',
    ]) {
      const res = run(command);
      assert.equal(res.status, 2, `Expected block: ${command} (${res.stderr})`);
    }

    for (const command of [
      "git -C src rm .github/workflows/x.yml",
      "env -C src rm .github/workflows/x.yml",
      'git -C "$DIR" status',
      'git -C "$DIR" rm /tmp/scratch/a',
      // Redirections belong to this shell, not to the directory the command changes into.
      "git -C .github log > notes.txt",
      'env -C "$DIR" ls > out.txt',
    ]) {
      const res = run(command);
      assert.equal(res.status, 0, `Expected allow: ${command} (${res.stderr})`);
    }
  });

  for (const command of [
    "rtk rm .kolid/baseline.sarif",
    "rtk git checkout HEAD -- .kolid/baseline.sarif",
    "rtk -u proxy sh -c 'rm .kolid/baseline.sarif'",
    "timeout -k 1 5 rm .kolid/baseline.sarif",
    "kolid scope clear",
    "cd src && npx @krisada-m/kolid scope add src/pay",
    "rm .kolid/scope.json",
  ]) {
    it(`sees through a wrapper: ${command}`, () => {
      assert.equal(runPreToolHook({ tool_name: "Bash", tool_input: { command } }).status, 2);
    });
  }

  it("lets a wrapped command that changes nothing through", () => {
    for (const command of ["kolid scope set src/ui", "kolid scope", "rtk git status", "rtk test pnpm test", "timeout 5 ls .kolid"]) {
      assert.equal(runPreToolHook({ tool_name: "Bash", tool_input: { command } }).status, 0, command);
    }
  });

  it("blocks parent deletion, `>&`, find, xargs and symlinks that reach a protected path", (t) => {
    const root = mkdtempSync(path.join(tmpdir(), "kolid-hook-reach-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(path.join(root, ".git"));
    mkdirSync(path.join(root, ".github/workflows"), { recursive: true });
    symlinkSync(".github/workflows", path.join(root, "wf"));
    symlinkSync(".env", path.join(root, "dangling"));
    const run = (command: string) => runPreToolHook({ tool_name: "Bash", tool_input: { command }, cwd: root }, root);

    for (const command of [
      "rm -rf .github",
      "rm -r .claude",
      "rm -rf ./.kolid",
      "rm -rf .",
      `rm -rf ${path.dirname(root)}`,
      "mv .github /tmp/gh",
      "mv evil.yml .github/workflows",
      "chmod -R 000 .github",
      "git rm -r .github",
      "cd .github && rm -rf workflows",
      "echo x >& .env",
      "echo x >&.env",
      "find . -delete",
      "find .github -name '*.yml' -delete",
      "find -L . -type f -exec rm {} \\;",
      "find . -exec sed -i s/a/b/ {} +",
      "find src -fprint .env",
      "echo .env | xargs rm",
      "ls | xargs -0 rm -f",
      "cat list | xargs -I{} mv {} /tmp/",
      "git ls-files | xargs -n 1 sed -i s/a/b/",
      "ls | xargs -I{} sh -c 'rm {}'",
      "echo x > wf/ci.yml",
      "echo x > dangling",
      "rm -rf wf/",
      "ln -s .github/workflows other && echo x > other/ci.yml",
      "ln -s ../.env config/env",
    ]) {
      const res = run(command);
      assert.equal(res.status, 2, `Expected block: ${command} (${res.stderr})`);
    }
    const edit = runPreToolHook({ tool_name: "Edit", tool_input: { file_path: "wf/ci.yml" }, cwd: root }, root);
    assert.equal(edit.status, 2, edit.stderr);

    for (const command of [
      "rm -rf src node_modules",
      "rm -rf .github/ISSUE_TEMPLATE",
      "rm .github",
      "rm -rf /tmp/kolid-scratch",
      "find src -name '*.bak' -delete",
      "find . -name '*.ts'",
      "find . -exec grep -l foo {} +",
      "ls | xargs grep foo",
      "cat list | xargs -I{} cp {} /tmp/backup/",
      "echo x 2>&1 >/dev/null",
      "echo hi >&2",
      "ln -s src/a.ts b.ts",
    ]) {
      const res = run(command);
      assert.equal(res.status, 0, `Expected allow: ${command} (${res.stderr})`);
    }
  });

  it("does not pay for child_process, which only the stop path needs", () => {
    const probe = 'process.on("exit", () => process.stderr.write(process.moduleLoadList.join("\\n")))';
    const res = spawnSync(
      process.execPath,
      ["--import", `data:text/javascript,${encodeURIComponent(probe)}`, CLI_BIN, "hook", "pre-tool"],
      { cwd: REPO_ROOT, input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "ls" } }), encoding: "utf8" },
    );
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr, /NativeModule fs/);
    assert.doesNotMatch(res.stderr, /NativeModule child_process/);
  });

  it("lets the agent repair a conflicted or invalid kolid.json and blocks every other target", (t) => {
    const cwd = mkdtempSync(path.join(tmpdir(), "kolid-hook-config-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const edit = (filePath: string) => ({ tool_name: "Edit", tool_input: { file_path: filePath } });
    const bash = (command: string) => ({ tool_name: "Bash", tool_input: { command } });
    const conflicted = '{\n<<<<<<< HEAD\n"version": 1,\n=======\n"version": 1,\n>>>>>>> theirs\n"domains": {}}\n';
    for (const content of [conflicted, "{ invalid"]) {
      writeFileSync(path.join(cwd, "kolid.json"), content);
      for (const payload of [
        edit("kolid.json"),
        edit(path.join(cwd, "kolid.json")),
        { tool_name: "Write", tool_input: { file_path: "./kolid.json", content: "{}" } },
        bash("git checkout --theirs kolid.json"),
        bash("git restore --source=HEAD -- kolid.json"),
      ]) {
        const res = runPreToolHook(payload, cwd);
        assert.equal(res.status, 0, `Expected repair allowed: ${JSON.stringify(payload)} (${res.stderr})`);
        assert.match(res.stderr, /warning/);
      }
      for (const payload of [
        edit("src/index.ts"),
        edit(".env"),
        bash("git checkout --theirs kolid.json && rm -rf src"),
        bash("git checkout --theirs kolid.json src/index.ts"),
        bash("git checkout --theirs kolid.json > .env"),
        bash("rm kolid.json"),
        bash("echo hi"),
      ]) {
        const res = runPreToolHook(payload, cwd);
        assert.equal(res.status, 2, `Expected block: ${JSON.stringify(payload)} (${res.stderr})`);
      }
    }

    const linked = mkdtempSync(path.join(tmpdir(), "kolid-hook-link-"));
    t.after(() => rmSync(linked, { recursive: true, force: true }));
    writeFileSync(path.join(cwd, "kolid.json"), conflicted);
    symlinkSync(path.join(cwd, "kolid.json"), path.join(linked, "kolid.json"));
    const res = runPreToolHook(edit("kolid.json"), linked);
    assert.equal(res.status, 2, res.stderr);
    assert.match(res.stderr, /symlink/i);
  });
});
