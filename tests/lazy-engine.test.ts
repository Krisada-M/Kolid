import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const FORBIDDEN_SPECIFIERS = [
  /(?:^|\/)@kolid\/ingest(?:$|\/)/,
  /(?:^|\/)packages\/ingest(?:$|\/)/,
  /(?:^|\/)ingest(?:$|\/)/,
  /web-tree-sitter/,
  /@pgsql\/parser/,
  /\.wasm(?:$|\?)/,
];

const STATIC_IMPORT_PATTERNS = [
  /\bimport\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g,
  /\bexport\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g,
  /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
];

const DYNAMIC_IMPORT_PATTERN = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;

function extractSpecifiers(source: string, includeDynamic: boolean): string[] {
  const patterns = includeDynamic
    ? [...STATIC_IMPORT_PATTERNS, DYNAMIC_IMPORT_PATTERN]
    : STATIC_IMPORT_PATTERNS;
  const specs: string[] = [];
  for (const pattern of patterns) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(source)) !== null) {
      if (match[1]) {
        specs.push(match[1]);
      }
    }
  }
  return specs;
}

function resolveWorkspaceFile(fromFile: string, specifier: string): string | null {
  if (specifier.startsWith(".")) {
    const base = path.resolve(path.dirname(fromFile), specifier);
    const candidates = [
      base,
      base.replace(/\.js$/, ".ts"),
      `${base}.ts`,
      path.join(base, "index.ts"),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    }
    return null;
  }

  if (specifier === "@kolid/kernel") {
    const entry = path.join(REPO_ROOT, "packages/kernel/src/index.ts");
    return fs.existsSync(entry) ? entry : null;
  }

  if (specifier === "@kolid/kernel/path-safety") {
    return path.join(REPO_ROOT, "packages", "kernel", "src", "path-safety.ts");
  }

  if (specifier === "@kolid/harness") {
    const entry = path.join(REPO_ROOT, "packages/harness/src/index.ts");
    return fs.existsSync(entry) ? entry : null;
  }

  if (specifier === "@kolid/harness/config-safety") {
    return path.join(REPO_ROOT, "packages", "harness", "src", "config-safety.ts");
  }

  if (specifier === "@kolid/harness/policy") {
    const entry = path.join(REPO_ROOT, "packages/harness/src/policy.ts");
    return fs.existsSync(entry) ? entry : null;
  }

  return null;
}

function collectTransitiveFiles(
  entryFile: string,
  options: { includeDynamic?: boolean } = {},
): {
  files: string[];
  violations: Array<{ file: string; specifier: string; reason: string }>;
} {
  const includeDynamic = options.includeDynamic ?? true;
  const visited = new Set<string>();
  const queue = [entryFile];
  const violations: Array<{ file: string; specifier: string; reason: string }> = [];

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || visited.has(current)) continue;
    visited.add(current);

    const source = fs.readFileSync(current, "utf8");
    const rel = path.relative(REPO_ROOT, current);

    if (/\bWebAssembly\b/.test(source)) {
      violations.push({
        file: rel,
        specifier: "WebAssembly",
        reason: "Direct WebAssembly usage is forbidden on read/hook paths",
      });
    }

    for (const specifier of extractSpecifiers(source, includeDynamic)) {
      for (const forbidden of FORBIDDEN_SPECIFIERS) {
        if (forbidden.test(specifier)) {
          violations.push({
            file: rel,
            specifier,
            reason: `Forbidden dependency matching ${forbidden}`,
          });
        }
      }

      const next = resolveWorkspaceFile(current, specifier);
      if (next && !visited.has(next)) {
        queue.push(next);
      }
    }
  }

  return { files: [...visited], violations };
}

describe("Lazy-Engine Boundary invariant", () => {
  it("cli/hook entrypoint exists and transitively avoids packages/ingest and WASM", () => {
    const hookEntry = path.join(REPO_ROOT, "packages/cli/src/commands/hook.ts");
    assert.equal(
      fs.existsSync(hookEntry),
      true,
      `Expected cli/hook entrypoint at ${path.relative(REPO_ROOT, hookEntry)}`,
    );

    const result = collectTransitiveFiles(hookEntry, { includeDynamic: true });
    assert.ok(result.files.length >= 2, "Expected cli/hook to traverse at least kernel/harness modules");
    assert.deepEqual(result.violations, [], `Lazy-Engine violations: ${JSON.stringify(result.violations)}`);
  });

  it("packages/cli/src/bin.ts does not eagerly import packages/ingest or WASM", () => {
    const binEntry = path.join(REPO_ROOT, "packages/cli/src/bin.ts");
    assert.equal(
      fs.existsSync(binEntry),
      true,
      `Expected CLI bin entrypoint at ${path.relative(REPO_ROOT, binEntry)}`,
    );

    const result = collectTransitiveFiles(binEntry, { includeDynamic: false });
    assert.deepEqual(result.violations, [], `Lazy-Engine violations: ${JSON.stringify(result.violations)}`);
  });

  it("packages/kernel stays language-agnostic without referencing ts/rust/sql/json", () => {
    const kernelDir = path.join(REPO_ROOT, "packages/kernel/src");
    assert.equal(fs.existsSync(kernelDir), true, "Expected packages/kernel/src directory");

    const entries = fs.readdirSync(kernelDir, { recursive: true, encoding: "utf8" });
    const tsFiles = entries.filter((f) => f.endsWith(".ts"));
    assert.ok(tsFiles.length > 0, "Expected at least one source file in packages/kernel/src");

    const forbidden = /\b(typescript|rust|sql|json)\b/i;
    const hits: Array<{ file: string; match: string }> = [];
    for (const relFile of tsFiles) {
      const fullPath = path.join(kernelDir, relFile);
      const source = fs.readFileSync(fullPath, "utf8");
      const m = forbidden.exec(source);
      if (m) {
        hits.push({ file: relFile, match: m[0] });
      }
    }

    assert.deepEqual(hits, [], `Language-agnostic kernel violations: ${JSON.stringify(hits)}`);
  });
});
