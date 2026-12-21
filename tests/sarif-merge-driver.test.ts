import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCanonicalSarifLog,
  evaluateRatchet,
  parseSarifLog,
  runSarifBaselineMergeDriver,
  serializeSarifLog,
  type SarifLog,
} from "../packages/sarif/dist/index.js";

function seedSarif(items: Array<{ ruleId: string; uri: string; snippet: string }>): string {
  const raw: SarifLog = {
    version: "2.1.0",
    runs: [
      {
        tool: { driver: { name: "biome" } },
        results: items.map((it) => ({
          ruleId: it.ruleId,
          level: "error",
          message: { text: it.ruleId },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: it.uri },
                region: { startLine: 1, snippet: { text: it.snippet } },
              },
            },
          ],
        })),
      },
    ],
  };
  const indexed = evaluateRatchet([raw], undefined);
  return serializeSarifLog(buildCanonicalSarifLog(indexed.newFindings));
}

describe("Pure Custom Git Merge Driver for .kolid/baseline.sarif", () => {
  it("computes O ∩ A ∩ B so fixes on either branch stay ratcheted away", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kolid-merge-"));
    try {
      const f1 = { ruleId: "r1", uri: "src/a.ts", snippet: "const a = 1;" };
      const f2 = { ruleId: "r2", uri: "src/b.ts", snippet: "const b = 2;" };
      const f3 = { ruleId: "r3", uri: "src/c.ts", snippet: "const c = 3;" };

      const oPath = join(dir, "O.sarif");
      const aPath = join(dir, "A.sarif");
      const bPath = join(dir, "B.sarif");

      // O has f1, f2, f3; A fixed f2; B fixed f3 -> Intersection keeps only f1
      await writeFile(oPath, seedSarif([f1, f2, f3]), "utf8");
      await writeFile(aPath, seedSarif([f1, f3]), "utf8");
      await writeFile(bPath, seedSarif([f1, f2]), "utf8");

      const outcome = await runSarifBaselineMergeDriver(oPath, aPath, bPath);
      assert.equal(outcome.exitCode, 0);
      assert.equal(outcome.keptCount, 1);
      assert.equal(outcome.ratchetedRemovedCount, 2);

      const merged = parseSarifLog(await readFile(aPath, "utf8"));
      assert.equal(merged.runs[0]?.results?.length, 1);
      assert.equal(merged.runs[0]?.results?.[0]?.ruleId, "r1");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps the lower count of identical findings and blocks a higher one", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "kolid-merge-count-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const same = { ruleId: "r1", uri: "src/a.ts", snippet: "const a = 1;" };
    const paths = { O: join(dir, "O.sarif"), A: join(dir, "A.sarif"), B: join(dir, "B.sarif") };
    const write = async (o: number, a: number, b: number) => {
      for (const [name, count] of [["O", o], ["A", a], ["B", b]] as const) {
        await writeFile(paths[name], seedSarif(Array.from({ length: count }, () => same)), "utf8");
      }
    };

    await write(3, 2, 3);
    const merged = await runSarifBaselineMergeDriver(paths.O, paths.A, paths.B);
    assert.equal(merged.exitCode, 0);
    assert.equal(merged.ratchetedRemovedCount, 1);
    assert.equal(parseSarifLog(await readFile(paths.A, "utf8")).runs[0]?.results?.length, 2);

    await write(1, 2, 1);
    const raised = await runSarifBaselineMergeDriver(paths.O, paths.A, paths.B);
    assert.equal(raised.exitCode, 1);
    assert.equal(raised.unauthorizedAdditions.length, 1);
  });

  it("blocks with exit 1 when either branch adds an unauthorized new baseline entry", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kolid-merge-block-"));
    try {
      const f1 = { ruleId: "r1", uri: "src/a.ts", snippet: "const a = 1;" };
      const fNew = { ruleId: "r-sneaky", uri: "src/x.ts", snippet: "eval(x);" };

      const oPath = join(dir, "O.sarif");
      const aPath = join(dir, "A.sarif");
      const bPath = join(dir, "B.sarif");

      await writeFile(oPath, seedSarif([f1]), "utf8");
      await writeFile(aPath, seedSarif([f1, fNew]), "utf8");
      await writeFile(bPath, seedSarif([f1]), "utf8");

      const outcome = await runSarifBaselineMergeDriver(oPath, aPath, bPath);
      assert.equal(outcome.exitCode, 1);
      assert.equal(outcome.unauthorizedAdditions.length, 1);
      assert.equal(outcome.unauthorizedAdditions[0]?.side, "ours");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
