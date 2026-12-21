import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCanonicalSarifLog,
  evaluateRatchet,
  parseSarifLog,
  serializeSarifLog,
  type SarifLog,
} from "../packages/sarif/dist/index.js";
import { runCheckCommand } from "../packages/cli/dist/commands/check.js";

function makeSampleLog(
  results: Array<{
    ruleId: string;
    level?: "error" | "warning" | "note";
    uri: string;
    startLine: number;
    snippet?: string;
    message?: string;
  }>,
  toolName = "biome",
): SarifLog {
  return {
    version: "2.1.0",
    runs: [
      {
        tool: { driver: { name: toolName } },
        results: results.map((r) => ({
          ruleId: r.ruleId,
          level: r.level ?? "error",
          message: { text: r.message ?? `Violation of ${r.ruleId}` },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: r.uri },
                region: {
                  startLine: r.startLine,
                  ...(r.snippet !== undefined ? { snippet: { text: r.snippet } } : {}),
                },
              },
            },
          ],
        })),
      },
    ],
  };
}

describe("SARIF 2.1.0 One-Way Ratchet (Ticket #2)", () => {
  it("keeps legacy finding 'unchanged' even after inserting 20 lines above it", () => {
    const fileBefore = [
      "export function calc(x: number) {",
      "  const unused = 42;",
      "  return x * 2;",
      "}",
    ].join("\n");

    const padding = Array.from({ length: 20 }, (_, i) => `// comment line ${i + 1}`).join("\n");
    const fileAfter = padding + "\n" + fileBefore;

    const baselineRaw = makeSampleLog([
      { ruleId: "lint/correctness/noUnusedVariables", uri: "src/calc.ts", startLine: 2 },
    ]);

    const firstPass = evaluateRatchet([baselineRaw], undefined, {
      sourceResolver: () => fileBefore,
    });
    const baseline = buildCanonicalSarifLog(firstPass.newFindings);

    const shiftedCurrent = makeSampleLog([
      { ruleId: "lint/correctness/noUnusedVariables", uri: "src/calc.ts", startLine: 22 },
    ]);

    const secondPass = evaluateRatchet([shiftedCurrent], baseline, {
      sourceResolver: () => fileAfter,
    });

    assert.equal(secondPass.shouldBlock, false);
    assert.equal(secondPass.newFindings.length, 0);
    assert.equal(secondPass.unchangedFindings.length, 1);
    assert.equal(secondPass.absentFindings.length, 0);
  });

  it("blocks new error findings and auto-shrinks baseline when legacy findings disappear", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kolid-ratchet-"));
    try {
      await mkdir(join(dir, ".kolid"), { recursive: true });
      await mkdir(join(dir, "src"), { recursive: true });

      const baselineLog = makeSampleLog([
        { ruleId: "rule-a", uri: "src/a.ts", startLine: 1, snippet: "const a = 1;" },
        { ruleId: "rule-b", uri: "src/b.ts", startLine: 1, snippet: "const b = 2;" },
      ]);
      const seeded = evaluateRatchet([baselineLog], undefined);
      const canonicalBaseline = buildCanonicalSarifLog(seeded.newFindings);
      const baselinePath = join(dir, ".kolid", "baseline.sarif");
      await writeFile(baselinePath, serializeSarifLog(canonicalBaseline), "utf8");

      // Case 1: rule-b fixed, no new errors -> pass + shrink baseline from 2 to 1
      const currentFixedPath = join(dir, "current-fixed.sarif");
      const currentFixed = makeSampleLog([
        { ruleId: "rule-a", uri: "src/a.ts", startLine: 1, snippet: "const a = 1;" },
      ]);
      await writeFile(currentFixedPath, JSON.stringify(currentFixed), "utf8");

      const passOutcome = await runCheckCommand({
        cwd: dir,
        baselinePath: ".kolid/baseline.sarif",
        ratchet: true,
        inputSarifPaths: ["current-fixed.sarif"],
      });

      assert.equal(passOutcome.exitCode, 0);
      assert.equal(passOutcome.shrunkCount, 1);
      assert.equal(passOutcome.unchangedCount, 1);

      const updatedBaseline = parseSarifLog(await readFile(baselinePath, "utf8"));
      assert.equal(updatedBaseline.runs[0]?.results?.length, 1);
      assert.equal(updatedBaseline.runs[0]?.results?.[0]?.ruleId, "rule-a");

      // Case 2: new error introduced -> block (exit 1)
      const currentNewErrPath = join(dir, "current-new.sarif");
      const currentNewErr = makeSampleLog([
        { ruleId: "rule-a", uri: "src/a.ts", startLine: 1, snippet: "const a = 1;" },
        { ruleId: "rule-c", uri: "src/c.ts", startLine: 5, snippet: "eval(userInput);" },
      ]);
      await writeFile(currentNewErrPath, JSON.stringify(currentNewErr), "utf8");

      const blockOutcome = await runCheckCommand({
        cwd: dir,
        baselinePath: ".kolid/baseline.sarif",
        ratchet: true,
        inputSarifPaths: ["current-new.sarif"],
      });

      assert.equal(blockOutcome.exitCode, 1);
      assert.equal(blockOutcome.blockingCount, 1);
      assert.match(blockOutcome.stderr, /rule-c/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("scopes --input --ratchet to the tools in the input, including runs with no results", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "kolid-ratchet-scope-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const finding = (tool: string) =>
      makeSampleLog([{ ruleId: "rule-a", uri: `src/${tool}.ts`, startLine: 1, snippet: "const a = 1;" }], tool);
    const baseline = evaluateRatchet([finding("biome"), finding("eslint"), finding("semgrep")], undefined);
    const baselinePath = join(dir, "baseline.sarif");
    await writeFile(baselinePath, serializeSarifLog(buildCanonicalSarifLog(baseline.newFindings)), "utf8");
    // biome ran clean, eslint still reports its finding, semgrep did not run.
    const input = { version: "2.1.0", runs: [...makeSampleLog([], "biome").runs, ...finding("eslint").runs] };
    await writeFile(join(dir, "current.sarif"), JSON.stringify(input), "utf8");

    const outcome = await runCheckCommand({
      cwd: dir,
      baselinePath: "baseline.sarif",
      ratchet: true,
      inputSarifPaths: ["current.sarif"],
    });

    assert.equal(outcome.exitCode, 0);
    assert.equal(outcome.shrunkCount, 1);
    const kept = parseSarifLog(await readFile(baselinePath, "utf8"))
      .runs.filter((run) => (run.results?.length ?? 0) > 0)
      .map((run) => run.tool.driver.name)
      .sort();
    assert.deepEqual(kept, ["eslint", "semgrep"]);
  });

  it("compares counts of identical findings in one file", () => {
    const same = { ruleId: "rule-a", uri: "src/a.ts", snippet: "foo(x as any);" };
    const log = (count: number) =>
      makeSampleLog(Array.from({ length: count }, (_, i) => ({ ...same, startLine: i + 1 })));
    const baseline = (count: number) => buildCanonicalSarifLog(evaluateRatchet([log(count)], undefined).newFindings);

    const added = evaluateRatchet([log(2)], baseline(1));
    assert.equal(added.blockingFindings.length, 1);
    assert.equal(added.unchangedFindings.length, 1);

    const fixed = evaluateRatchet([log(1)], baseline(2));
    assert.equal(fixed.absentFindings.length, 1);
    assert.equal(fixed.nextBaseline.runs[0]?.results?.length, 1);

    // The same report supplied twice is not twice the findings.
    const repeated = evaluateRatchet([log(2), log(2)], baseline(2));
    assert.equal(repeated.newFindings.length, 0);
    assert.equal(repeated.unchangedFindings.length, 2);
  });

  it("enforces language-agnostic invariant in packages/sarif/src", async () => {
    const filesToCheck = ["types.ts", "fingerprint.ts", "serialize.ts", "ratchet.ts", "index.ts"];
    const forbidden = /\b(typescript|rust|sql)\b/i;
    for (const file of filesToCheck) {
      const content = await readFile(join("packages", "sarif", "src", file), "utf8");
      assert.equal(
        forbidden.test(content),
        false,
        `packages/sarif/src/${file} must remain language-agnostic`,
      );
    }
  });
});
