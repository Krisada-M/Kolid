import { runSarifBaselineMergeDriver } from "@kolid/sarif";

export async function runBaselineMergeCommand(
  args: readonly string[],
): Promise<{ exitCode: 0 | 1; stderr: string }> {
  const [basePath, oursPath, theirsPath, repoRelPath] = args;
  if (basePath === undefined || oursPath === undefined || theirsPath === undefined) {
    return {
      exitCode: 1,
      stderr: "Usage: kolid baseline merge <base:%O> <ours:%A> <theirs:%B> [path:%P]\n",
    };
  }

  const outcome = await runSarifBaselineMergeDriver(
    basePath,
    oursPath,
    theirsPath,
    repoRelPath ?? ".kolid/baseline.sarif",
  );
  return { exitCode: outcome.exitCode, stderr: outcome.stderr };
}
