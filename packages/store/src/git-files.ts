import { execFileSync, spawn } from "node:child_process";
import type { RepoFiles } from "@kolid/kernel/graph-types";

export interface GitTreeBlob {
  path: string;
  oid: string;
  sizeBytes: number;
}

function gitOutput(cwd: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 256 * 1024 * 1024,
    });
  } catch {
    return undefined;
  }
}

/** Tracked paths from `git ls-files -z`, or `undefined` outside a Git repository. */
export function listTrackedFiles(repoRoot: string): string[] | undefined {
  const raw = gitOutput(repoRoot, ["ls-files", "-z"]);
  return raw?.split("\u0000").filter((p) => p.length > 0);
}

/**
 * Dirty paths from `git status --porcelain -z` (staged, unstaged, and untracked),
 * or `undefined` outside a Git repository. Rename/copy sources are reported too.
 */
export function listDirtyPaths(repoRoot: string): string[] | undefined {
  const raw = gitOutput(repoRoot, ["status", "--porcelain", "-z", "--untracked-files=all"]);
  if (raw === undefined) return undefined;
  const tokens = raw.split("\u0000").filter((t) => t.length > 0);
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i]!;
    out.push(entry.slice(3));
    const xy = entry.slice(0, 2);
    if (xy.includes("R") || xy.includes("C")) {
      const source = tokens[++i];
      if (source !== undefined) out.push(source);
    }
  }
  return out;
}

/**
 * Regular-file blobs committed at `sha` (symlinks and submodules excluded),
 * or `undefined` when Git cannot read that tree.
 */
export function listGitTreeBlobs(repoRoot: string, sha: string): GitTreeBlob[] | undefined {
  const raw = gitOutput(repoRoot, ["ls-tree", "-r", "-z", "--long", "--full-tree", sha]);
  if (raw === undefined) return undefined;
  const out: GitTreeBlob[] = [];
  for (const record of raw.split("\u0000")) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [mode, type, oid, size] = record.slice(0, tab).split(/\s+/);
    if (type !== "blob" || mode === "120000" || oid === undefined) continue;
    out.push({ path: record.slice(tab + 1), oid, sizeBytes: Number(size) });
  }
  return out;
}

/**
 * The committed tree as `RepoFiles`. Extraction reads few files besides the one it parses
 * (configs, manifests, barrel targets), so blobs are fetched one by one and cached.
 */
export function commitFiles(repoRoot: string, blobs: readonly GitTreeBlob[]): RepoFiles {
  const oids = new Map(blobs.map((blob) => [blob.path, blob.oid]));
  /** Directory path -> names of its subdirectories. */
  const directories = new Map<string, Set<string>>([["", new Set()]]);
  for (const { path } of blobs) {
    const parts = path.split("/").slice(0, -1);
    let parent = "";
    for (const name of parts) {
      directories.get(parent)!.add(name);
      parent = parent === "" ? name : `${parent}/${name}`;
      if (!directories.has(parent)) directories.set(parent, new Set());
    }
  }
  const contents = new Map<string, string | undefined>();
  return {
    isFile: (path) => oids.has(path),
    isDirectory: (path) => directories.has(path),
    subdirectories: (path) => [...(directories.get(path) ?? [])],
    read(path) {
      const oid = oids.get(path);
      if (oid === undefined) return undefined;
      if (!contents.has(oid)) contents.set(oid, gitOutput(repoRoot, ["cat-file", "blob", oid]));
      return contents.get(oid);
    },
  };
}

/** Read blob contents from the Git object store in one `git cat-file --batch` round trip. */
export function readGitBlobs(repoRoot: string, oids: readonly string[]): Promise<Map<string, Buffer>> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["cat-file", "--batch"], {
      cwd: repoRoot,
      stdio: ["pipe", "pipe", "ignore"],
    });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`git cat-file --batch exited with code ${String(code)}`));
        return;
      }
      const buf = Buffer.concat(chunks);
      const blobs = new Map<string, Buffer>();
      let pos = 0;
      while (pos < buf.length) {
        const eol = buf.indexOf(0x0a, pos);
        if (eol < 0) break;
        const [oid, type, size] = buf.toString("utf8", pos, eol).split(" ");
        pos = eol + 1;
        if (oid === undefined || type === "missing" || size === undefined) continue;
        const len = Number(size);
        blobs.set(oid, buf.subarray(pos, pos + len));
        pos += len + 1;
      }
      resolve(blobs);
    });
    child.stdin.end(oids.length > 0 ? `${oids.join("\n")}\n` : "");
  });
}
