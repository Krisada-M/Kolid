import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { LazyDomainRegistry } from "../packages/ingest/dist/index.js";

describe("Microkernel Language-Agnostic & Lazy-Load Invariants (Ticket #5)", () => {
  it("forbids language names in kernel, store, analyze, sarif, and mcp", async () => {
    const corePackages = ["kernel", "store", "analyze", "sarif", "mcp"];
    const forbidden = /\b(typescript|rust|sql|json)\b/i;

    for (const pkg of corePackages) {
      const srcDir = join("packages", pkg, "src");
      const entries = await readdir(srcDir);
      for (const file of entries) {
        if (!file.endsWith(".ts")) continue;
        const text = await readFile(join(srcDir, file), "utf8");
        // Ignore standard JSON/JSON-RPC/schema/node:sqlite protocol identifiers
        const sanitized = text
          .replace(/\bJSON\.(parse|stringify)\b/g, "")
          .replace(/JSON-RPC/g, "")
          .replace(/application\/json/g, "")
          .replace(/https:\/\/json\.schemastore\.org\/sarif-2\.1\.0\.json/g, "")
          .replace(/metadata_json|metadataJson/g, "")
          .replace(/node:sqlite/g, "")
          .replace(/Sqlite\w*/g, "")
          .replace(/sqlite-compat/g, "");
        assert.equal(
          forbidden.test(sanitized),
          false,
          `packages/${pkg}/src/${file} leaked a domain/language name into the core`,
        );
      }
    }
  });

  it("does NOT load Rust provider when indexing a repo without .rs files", async () => {
    let rustLoaded = false;
    const registry = new LazyDomainRegistry();

    registry.register({
      id: "json",
      canHandle: (p) => p.endsWith(".json"),
      load: async () => {
        const { JsonDomainProvider } = await import("../packs/json/dist/index.js");
        return new JsonDomainProvider();
      },
    });
    registry.register({
      id: "rust",
      canHandle: (p) => p.endsWith(".rs") || p.endsWith("Cargo.toml"),
      load: async () => {
        rustLoaded = true;
        const { RustDomainProvider } = await import("../packs/rust/dist/index.js");
        return new RustDomainProvider();
      },
    });

    await registry.extractFile({
      repoRoot: ".",
      relativePath: "package.json",
      sourceText: '{"name":"demo-pkg"}',
      sizeBytes: 19,
    });

    assert.equal(rustLoaded, false);
    assert.deepEqual(registry.getLoadedProviderIds(), ["json"]);
  });
});
