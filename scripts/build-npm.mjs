import { chmodSync, copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { builtinModules, createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = path.join(REPO_ROOT, "dist", "npm");
const ENTRY_POINTS = ["bin.ts", "extract-worker.ts", "plugin-host.ts", "progress-thread.ts"].map((file) => path.join(REPO_ROOT, "packages", "cli", "src", file));

const WORKSPACE_ALIASES = new Map([
  ["@kolid/kernel", "packages/kernel/src/index.ts"],
  ["@kolid/kernel/graph-types", "packages/kernel/src/graph-types.ts"],
  ["@kolid/kernel/path-safety", "packages/kernel/src/path-safety.ts"],
  ["@kolid/harness", "packages/harness/src/index.ts"],
  ["@kolid/harness/policy", "packages/harness/src/policy.ts"],
  ["@kolid/harness/config-safety", "packages/harness/src/config-safety.ts"],
  ["@kolid/sarif", "packages/sarif/src/index.ts"],
  ["@kolid/store", "packages/store/src/index.ts"],
  ["@kolid/ingest", "packages/ingest/src/index.ts"],
  ["@kolid/analyze", "packages/analyze/src/index.ts"],
  ["@kolid/mcp", "packages/mcp/src/index.ts"],
  ["@kolid/pack-ts", "packs/ts/src/index.ts"],
  ["@kolid/pack-sql", "packs/sql/src/index.ts"],
  ["@kolid/pack-sql/query", "packs/sql/src/query.ts"],
  ["@kolid/pack-sql/orm", "packs/sql/src/orm.ts"],
  ["@kolid/pack-json", "packs/json/src/index.ts"],
  ["@kolid/pack-rust", "packs/rust/src/index.ts"],
  ["@kolid/pack-go", "packs/go/src/index.ts"],
  ["@kolid/pack-python", "packs/python/src/index.ts"],
  ["@kolid/syntax", "packs/syntax/src/index.ts"],
]);

/** @type {import("esbuild").Plugin} */
const kolidWorkspaceAliasPlugin = {
  name: "kolid-workspace-aliases",
  setup(esbuild) {
    esbuild.onResolve({ filter: /^@kolid\// }, (args) => {
      const targetRel = WORKSPACE_ALIASES.get(args.path);
      if (!targetRel) {
        return {
          errors: [{ text: `Unknown @kolid workspace specifier: ${args.path}` }],
        };
      }
      const absPath = path.join(REPO_ROOT, targetRel);
      if (!existsSync(absPath)) {
        return {
          errors: [{ text: `Missing workspace entry for ${args.path}: ${absPath}` }],
        };
      }
      return { path: absPath };
    });
  },
};

rmSync(OUT_DIR, { recursive: true, force: true });

const result = await build({
  entryPoints: ENTRY_POINTS,
  outdir: OUT_DIR,
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "node",
  target: "node22",
  chunkNames: "chunks/[name]-[hash]",
  metafile: true,
  sourcemap: false,
  minify: false,
  treeShaking: true,
  logLevel: "info",
  plugins: [kolidWorkspaceAliasPlugin],
});

// Enforce zero non-builtin runtime dependencies in generated npm artifacts
const forbiddenExternals = new Set();
for (const output of Object.values(result.metafile.outputs)) {
  for (const imp of output.imports) {
    if (imp.external && !imp.path.startsWith("node:") && !builtinModules.includes(imp.path)) {
      forbiddenExternals.add(imp.path);
    }
  }
}

if (forbiddenExternals.size > 0) {
  throw new Error(
    `npm bundle leaked non-builtin external dependencies: ${[...forbiddenExternals].join(", ")}`,
  );
}

// Grammars load on demand from dist/npm/wasm, so the package needs no install-time dependency.
const requireFromRoot = createRequire(import.meta.url);
mkdirSync(path.join(OUT_DIR, "wasm"), { recursive: true });
for (const [pkg, file] of [
  ["web-tree-sitter", "web-tree-sitter.wasm"],
  ["tree-sitter-typescript", "tree-sitter-typescript.wasm"],
  ["tree-sitter-typescript", "tree-sitter-tsx.wasm"],
  ["tree-sitter-python", "tree-sitter-python.wasm"],
  ["tree-sitter-go", "tree-sitter-go.wasm"],
  ["tree-sitter-rust", "tree-sitter-rust.wasm"],
]) {
  copyFileSync(requireFromRoot.resolve(`${pkg}/${file}`), path.join(OUT_DIR, "wasm", file));
}

for (const pkg of ["web-tree-sitter", "tree-sitter-typescript", "tree-sitter-python", "tree-sitter-go", "tree-sitter-rust"]) {
  const license = path.join(REPO_ROOT, "node_modules", pkg, "LICENSE");
  copyFileSync(license, path.join(OUT_DIR, "wasm", `${pkg}.LICENSE`));
}

const binOut = path.join(OUT_DIR, "bin.js");
chmodSync(binOut, 0o755);

const chunkCount = Object.keys(result.metafile.outputs).length;
console.error(`[build:npm] emitted ${chunkCount} ESM file(s) to dist/npm/ (bin: dist/npm/bin.js)`);
