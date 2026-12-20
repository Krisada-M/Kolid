import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export interface SyntheticScar {
  id: string;
  filePath: string;
  touches: string[];
  wound: string;
  trap: string;
  reflex: string;
}

/**
 * Parse a `.kolid/learnings/*.md` Synthetic Scar file (`Wound / Trap / Reflex`)
 * anchored to `touches:` symbol URIs or relative paths.
 */
export function parseLearningMarkdown(filePath: string, content: string): SyntheticScar | undefined {
  const text = content.replaceAll("\r\n", "\n");
  const touches: string[] = [];
  const touchLineMatch = /^touches:\s*(.+)$/im.exec(text);
  if (touchLineMatch?.[1] !== undefined) {
    for (const item of touchLineMatch[1].split(",")) {
      const cleaned = item.trim().replace(/^["'`]|["'`]$/g, "");
      if (cleaned.length > 0) touches.push(cleaned);
    }
  }

  const wound = /^\s*(?:##\s*)?Wound:\s*(.+)$/im.exec(text)?.[1]?.trim() ?? "";
  const trap = /^\s*(?:##\s*)?Trap:\s*(.+)$/im.exec(text)?.[1]?.trim() ?? "";
  const reflex = /^\s*(?:##\s*)?Reflex:\s*(.+)$/im.exec(text)?.[1]?.trim() ?? "";

  if (touches.length === 0 || reflex.length === 0) {
    return undefined;
  }

  return {
    id: filePath,
    filePath,
    touches,
    wound,
    trap,
    reflex,
  };
}

/**
 * Load all Synthetic Scars from `<repoRoot>/.kolid/learnings/` and return
 * only those relevant to the target symbol URIs / file paths (Progressive Disclosure).
 */
export async function findRelevantLearnings(
  repoRoot: string,
  targets: readonly string[],
): Promise<SyntheticScar[]> {
  const dir = join(repoRoot, ".kolid", "learnings");
  if (!existsSync(dir) || targets.length === 0) return [];

  const entries = await readdir(dir);
  const matched: SyntheticScar[] = [];

  for (const name of entries) {
    if (!name.endsWith(".md")) continue;
    const fullPath = join(dir, name);
    const content = await readFile(fullPath, "utf8");
    const scar = parseLearningMarkdown(name, content);
    if (scar === undefined) continue;

    const hits = scar.touches.some((t) =>
      targets.some((target) => target === t || target.includes(t)),
    );
    if (hits) {
      matched.push(scar);
    }
  }

  return matched;
}
