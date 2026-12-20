import { execFileSync } from "node:child_process";
import { lstat, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

const GITATTRIBUTES_LINE = ".kolid/baseline.sarif merge=kolid-sarif";

/**
 * Safely register Kolid's Pure Custom Git Merge Driver in `.gitattributes`
 * and local `.git/config` (zero-destructive, refuses symlinks and conflict markers).
 */
export async function installSarifGitMergeDriver(
  repoRoot: string,
): Promise<{ gitattributesUpdated: boolean; gitConfigUpdated: boolean }> {
  const attrsPath = join(repoRoot, ".gitattributes");
  let existing = "";

  try {
    const st = await lstat(attrsPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to modify symlink: ${attrsPath}`);
    }
    existing = await readFile(attrsPath, "utf8");
  } catch (err) {
    if (
      !(
        typeof err === "object" &&
        err !== null &&
        "code" in err &&
        (err as { code?: unknown }).code === "ENOENT"
      )
    ) {
      throw err;
    }
  }

  if (/^(<<<<<<<|=======|>>>>>>>)/m.test(existing)) {
    throw new Error(`Refusing to modify .gitattributes containing merge conflict markers.`);
  }

  let gitattributesUpdated = false;
  if (!existing.includes(GITATTRIBUTES_LINE)) {
    const prefix = existing.length > 0 && !existing.endsWith("\n") ? existing + "\n" : existing;
    const nextContent = prefix + GITATTRIBUTES_LINE + "\n";
    const tmp = `${attrsPath}.kolid-tmp-${process.pid}`;
    await writeFile(tmp, nextContent, "utf8");
    await rename(tmp, attrsPath);
    gitattributesUpdated = true;
  }

  let gitConfigUpdated = false;
  try {
    execFileSync(
      "git",
      ["config", "--local", "merge.kolid-sarif.name", "Kolid Pure One-Way Ratchet SARIF Merge Driver"],
      { cwd: repoRoot, stdio: "ignore" },
    );
    execFileSync(
      "git",
      ["config", "--local", "merge.kolid-sarif.driver", "kolid baseline merge %O %A %B %P"],
      { cwd: repoRoot, stdio: "ignore" },
    );
    gitConfigUpdated = true;
  } catch {
    gitConfigUpdated = false;
  }

  return { gitattributesUpdated, gitConfigUpdated };
}
