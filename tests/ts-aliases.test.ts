import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { RepoFiles } from "../packages/kernel/dist/graph-types.js";
import { resolveTsImportPath, tsPathAliasesFor } from "../packs/ts/dist/index.js";

function repo(contents: Record<string, string>): RepoFiles {
  const names = Object.keys(contents);
  return {
    isFile: (p) => p in contents,
    isDirectory: (p) => names.some((n) => n.startsWith(`${p}/`)),
    subdirectories: (p) => [...new Set(names.filter((n) => n.startsWith(`${p}/`)).map((n) => n.slice(p.length + 1).split("/")).filter((s) => s.length > 1).map((s) => s[0] ?? ""))],
    read: (p) => contents[p],
  };
}

function resolver(contents: Record<string, string>) {
  const files = repo(contents);
  return (from: string, spec: string) => resolveTsImportPath("/repo", from, spec, tsPathAliasesFor("/repo", from, files), files);
}

describe("tsconfig path aliases", () => {
  it("reads globs, comments and trailing commas", () => {
    const resolve = resolver({
      "tsconfig.json": `{
        // aliases
        "compilerOptions": { "paths": { "@v/*": ["./packages/*/src"], "@v/compat": ["./packages/v-compat/src"], } },
        "include": ["packages/*/src", "packages/*/__tests__"], /* end */
      }`,
      "packages/shared/src/index.ts": "",
      "packages/v-compat/src/index.ts": "",
    });
    assert.equal(resolve("packages/a/src/x.ts", "@v/shared"), "packages/shared/src/index.ts");
    assert.equal(resolve("packages/a/src/x.ts", "@v/compat"), "packages/v-compat/src/index.ts");
  });

  it("uses the nearest package's tsconfig, then the root's", () => {
    const paths = (p: string) => JSON.stringify({ compilerOptions: { paths: { [p]: ["./src/*"] } } });
    const resolve = resolver({
      "tsconfig.json": paths("~/*"),
      "src/root.ts": "",
      "apps/web/tsconfig.json": paths("@/*"),
      "apps/web/src/lib/a.ts": "",
      "apps/admin/tsconfig.json": JSON.stringify({ extends: ["@tsconfig/node22", "./base.json"] }),
      "apps/admin/base.json": paths("@/*"),
      "apps/admin/src/lib/a.ts": "",
    });
    assert.equal(resolve("apps/web/src/page.ts", "@/lib/a"), "apps/web/src/lib/a.ts");
    assert.equal(resolve("apps/admin/src/page.ts", "@/lib/a"), "apps/admin/src/lib/a.ts");
    assert.equal(resolve("tools/run.ts", "~/root"), "src/root.ts");
  });

  it("falls back to a workspace package's source index when its entry is not built", () => {
    const resolve = resolver({
      "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
      "packages/kit/package.json": JSON.stringify({ name: "@x/kit", exports: { ".": "./dist/kit.esm.js" } }),
      "packages/kit/src/index.ts": "",
    });
    assert.equal(resolve("packages/app/src/a.ts", "@x/kit"), "packages/kit/src/index.ts");
  });
});
