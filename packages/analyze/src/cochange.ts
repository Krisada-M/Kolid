import { execFileSync } from "node:child_process";

export interface CoChangePair {
  fileA: string;
  fileB: string;
  coChangeCount: number;
  couplingRatio: number;
}

export interface FileHotspot {
  filePath: string;
  commitCount: number;
}

export interface CoChangeReport {
  analyzedCommits: number;
  skippedBulkCommits: number;
  pairs: CoChangePair[];
  hotspots: FileHotspot[];
}

export interface AnalyzeCoChangeOptions {
  maxCommits?: number | undefined;
  maxFilesPerCommit?: number | undefined;
  minCoChangeCount?: number | undefined;
  minCouplingRatio?: number | undefined;
}

/**
 * Parse git log commit batches and mine temporal co-change coupling + churn hotspots.
 * Automatically ignores bulk commits (> maxFilesPerCommit, default 50) such as
 * formatter sweeps or mass renames so they do not pollute coupling scores.
 */
export function computeCoChangeFromCommitList(
  commits: ReadonlyArray<readonly string[]>,
  options: AnalyzeCoChangeOptions = {},
): CoChangeReport {
  const maxFilesPerCommit = options.maxFilesPerCommit ?? 50;
  const minCoChangeCount = options.minCoChangeCount ?? 2;
  const minCouplingRatio = options.minCouplingRatio ?? 0.3;

  const fileCounts = new Map<string, number>();
  const pairCounts = new Map<string, number>();
  let analyzedCommits = 0;
  let skippedBulkCommits = 0;

  for (const rawFiles of commits) {
    const uniqueFiles = [...new Set(rawFiles.map((f) => f.trim()).filter((f) => f.length > 0))].sort();
    if (uniqueFiles.length === 0) continue;
    if (uniqueFiles.length > maxFilesPerCommit) {
      skippedBulkCommits++;
      continue;
    }

    analyzedCommits++;
    for (const f of uniqueFiles) {
      fileCounts.set(f, (fileCounts.get(f) ?? 0) + 1);
    }

    for (let i = 0; i < uniqueFiles.length; i++) {
      const a = uniqueFiles[i]!;
      for (let j = i + 1; j < uniqueFiles.length; j++) {
        const b = uniqueFiles[j]!;
        const key = `${a}\u0000${b}`;
        pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
      }
    }
  }

  const pairs: CoChangePair[] = [];
  for (const [key, count] of pairCounts) {
    if (count < minCoChangeCount) continue;
    const [fileA, fileB] = key.split("\u0000");
    if (fileA === undefined || fileB === undefined) continue;
    const denom = Math.min(fileCounts.get(fileA) ?? 1, fileCounts.get(fileB) ?? 1);
    const ratio = count / denom;
    if (ratio >= minCouplingRatio) {
      pairs.push({
        fileA,
        fileB,
        coChangeCount: count,
        couplingRatio: Number(ratio.toFixed(3)),
      });
    }
  }

  pairs.sort((a, b) => b.coChangeCount - a.coChangeCount || b.couplingRatio - a.couplingRatio);

  const hotspots: FileHotspot[] = [...fileCounts.entries()]
    .map(([filePath, commitCount]) => ({ filePath, commitCount }))
    .sort((a, b) => b.commitCount - a.commitCount);

  return {
    analyzedCommits,
    skippedBulkCommits,
    pairs,
    hotspots,
  };
}

export function mineGitCoChange(
  repoRoot: string,
  options: AnalyzeCoChangeOptions = {},
): CoChangeReport {
  const maxCommits = options.maxCommits ?? 300;
  let raw = "";
  try {
    raw = execFileSync(
      "git",
      ["log", `-n`, String(maxCommits), "--pretty=format:---COMMIT---", "--name-only"],
      { cwd: repoRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
    );
  } catch {
    return { analyzedCommits: 0, skippedBulkCommits: 0, pairs: [], hotspots: [] };
  }

  const commits: string[][] = [];
  let current: string[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "---COMMIT---") {
      if (current.length > 0) commits.push(current);
      current = [];
    } else if (trimmed.length > 0) {
      current.push(trimmed);
    }
  }
  if (current.length > 0) commits.push(current);

  return computeCoChangeFromCommitList(commits, options);
}
