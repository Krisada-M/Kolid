import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

describe("package license", () => {
  it("declares MIT in package.json and ships the license text", async () => {
    const manifest = JSON.parse(await readFile("package.json", "utf8")) as { license?: string };
    assert.equal(manifest.license, "MIT");
    assert.match(await readFile("LICENSE", "utf8"), /^MIT License\n/);
  });
});
