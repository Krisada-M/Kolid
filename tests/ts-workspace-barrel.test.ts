import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBaseStore, UnifiedReadView } from "../packages/store/dist/index.js";
import { computeReverseImpact } from "../packages/analyze/dist/index.js";
import { LazyDomainRegistry } from "../packages/ingest/dist/index.js";
import {
  TsDomainProvider,
  clearTsAliasCache,
  clearWorkspaceCache,
} from "../packs/ts/dist/index.js";

describe("TS Workspace, Multiline Import, Wildcard Barrel & Generic Arrow Resolution", () => {
  it("traces reverse impact across workspace packages, named & wildcard barrels, generic arrows, and tsconfig.base.json", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kolid-barrel-"));
    try {
      clearWorkspaceCache();
      clearTsAliasCache();

      await writeFile(
        join(dir, "pnpm-workspace.yaml"),
        'packages:\n  - "packages/*"\n',
        "utf8",
      );
      await writeFile(
        join(dir, "tsconfig.base.json"),
        JSON.stringify({
          compilerOptions: {
            baseUrl: ".",
            paths: { "@shared/*": ["packages/sarif/src/*"] },
          },
        }),
        "utf8",
      );

      // Package A: @demo/sarif with named barrel + wildcard `export *` barrel
      await mkdir(join(dir, "packages/sarif/src"), { recursive: true });
      await writeFile(
        join(dir, "packages/sarif/package.json"),
        JSON.stringify({
          name: "@demo/sarif",
          exports: { ".": { default: "./dist/index.js", types: "./dist/index.d.ts" } },
        }),
        "utf8",
      );
      await writeFile(
        join(dir, "packages/sarif/src/ratchet.ts"),
        "export function evaluateRatchet(x: number) { return x > 0; }\n",
        "utf8",
      );
      await writeFile(
        join(dir, "packages/sarif/src/wildcard-mod.ts"),
        "export const wrapValue = <T>(v: T): T => v;\n",
        "utf8",
      );
      await writeFile(
        join(dir, "packages/sarif/src/index.ts"),
        [
          "export {",
          "  evaluateRatchet,",
          "  evaluateRatchet as runRatchetAlias,",
          '} from "./ratchet.js";',
          'export * from "./wildcard-mod.js";',
        ].join("\n") + "\n",
        "utf8",
      );

      // Package B: @demo/cli importing both evaluateRatchet and wildcard-exported wrapValue
      await mkdir(join(dir, "packages/cli/src"), { recursive: true });
      await writeFile(
        join(dir, "packages/cli/package.json"),
        JSON.stringify({ name: "@demo/cli" }),
        "utf8",
      );
      await writeFile(
        join(dir, "packages/cli/src/check.ts"),
        [
          "import {",
          "  evaluateRatchet,",
          "  runRatchetAlias,",
          "  wrapValue,",
          '} from "@demo/sarif";',
          "export function runCheck() {",
          "  return evaluateRatchet(1) && runRatchetAlias(2) && Boolean(wrapValue(true));",
          "}",
        ].join("\n") + "\n",
        "utf8",
      );

      // Test file importing compiled dist/index.js -> maps back to src/index.ts
      await mkdir(join(dir, "tests"), { recursive: true });
      await writeFile(
        join(dir, "tests/check.test.ts"),
        [
          'import { evaluateRatchet } from "../packages/sarif/dist/index.js";',
          "export function verify() { return evaluateRatchet(5); }",
        ].join("\n") + "\n",
        "utf8",
      );

      const registry = new LazyDomainRegistry();
      registry.registerEager(new TsDomainProvider());

      const baseDbPath = join(dir, ".kolid", "base.db");
      await buildBaseStore({
        repoRoot: dir,
        baseDbPath,
        extractFile: (ctx) => registry.extractFile(ctx),
      });

      const view = new UnifiedReadView(baseDbPath);
      try {
        const impact = computeReverseImpact(
          view,
          "ts://packages/sarif/src/ratchet.ts#evaluateRatchet",
          { maxDepth: 4 },
        );

        assert.notEqual(impact.risk, "UNKNOWN");
        const sources = impact.hops.map((h) => h.sourceUri);
        assert.ok(
          sources.includes("ts://packages/sarif/src/index.ts#evaluateRatchet"),
          `Expected barrel hop in ${JSON.stringify(sources)}`,
        );
        assert.ok(
          sources.includes("ts://packages/cli/src/check.ts#runCheck"),
          `Expected workspace caller runCheck in ${JSON.stringify(sources)}`,
        );
        assert.ok(
          sources.includes("ts://tests/check.test.ts#verify"),
          `Expected dist->src test caller verify in ${JSON.stringify(sources)}`,
        );

        // Verify wildcard `export *` + generic arrow function `wrapValue` traversal
        const wildcardImpact = computeReverseImpact(
          view,
          "ts://packages/sarif/src/wildcard-mod.ts#wrapValue",
          { maxDepth: 4 },
        );
        const wildcardSources = wildcardImpact.hops.map((h) => h.sourceUri);
        assert.ok(
          wildcardSources.includes("ts://packages/cli/src/check.ts#runCheck"),
          `Expected wildcard barrel caller runCheck in ${JSON.stringify(wildcardSources)}`,
        );
      } finally {
        view.close();
      }
    } finally {
      clearWorkspaceCache();
      clearTsAliasCache();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps all 4 workflow micro-skills concise (< 80 lines) with valid frontmatter", async () => {
    const skillNames = ["kolid", "kolid-slice", "kolid-build", "kolid-review", "kolid-qa"];
    for (const name of skillNames) {
      const text = await readFile(join("skills", name, "SKILL.md"), "utf8");
      const lineCount = text.split(/\r?\n/).length;
      assert.ok(
        lineCount <= 80,
        `skills/${name}/SKILL.md has ${lineCount} lines (must be <= 80 to preserve agy 20k budget)`,
      );
      assert.match(text, new RegExp(`^---[\\s\\S]*name:\\s*${name}\\b`));
      assert.match(text, /^---[\s\S]*description:\s*.+/);
    }
  });
});
