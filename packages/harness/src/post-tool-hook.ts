export interface PostToolImpactItem {
  sourceUri: string;
  filePath: string;
  kind: string;
  provenance: string;
  depth: number;
}

export interface PostToolHookDecision {
  exitCode: 0;
  stdout: string;
}

/**
 * Fail-Open PostToolUse Hook: formats top-8 upstream blast radius after
 * an edit without ever blocking the agent (always returns exitCode 0).
 */
export async function evaluatePostToolHook(
  editedFilePath: string,
  computeImpactForFile: (filePath: string) => Promise<PostToolImpactItem[]>,
  budgetMs = 300,
): Promise<PostToolHookDecision> {
  try {
    const items = await Promise.race([
      computeImpactForFile(editedFilePath),
      new Promise<PostToolImpactItem[]>((resolve) => {
        setTimeout(() => resolve([]), budgetMs);
      }),
    ]);

    if (items.length === 0) {
      return { exitCode: 0, stdout: "" };
    }

    const top = items.slice(0, 8);
    const lines = [
      `[kolid post-tool] Top ${top.length} upstream impact(s) for ${editedFilePath}:`,
      ...top.map(
        (i) => `  - d=${i.depth} ${i.sourceUri} (${i.filePath}) [${i.kind}, ${i.provenance}]`,
      ),
    ];
    return { exitCode: 0, stdout: lines.join("\n") + "\n" };
  } catch {
    // Fail-open by contract
    return { exitCode: 0, stdout: "" };
  }
}
