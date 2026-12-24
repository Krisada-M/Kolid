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

const READ_AHEAD_FILES = 256;
const READ_AHEAD_BYTES = 8 * 1024 * 1024;

/**
 * The committed tree as `RepoFiles`. Following imports reads many files, and one Git process
 * per file dominates indexing, so a miss also fetches the next files with the same extension.
 */
export function commitFiles(repoRoot: string, blobs: readonly GitTreeBlob[]): RepoFiles {
  const oids = new Map(blobs.map((blob) => [blob.path, blob.oid]));
  /** Directory path -> names of its subdirectories. */
  const directories = new Map<string, Set<string>>([["", new Set()]]);
  const listings = new Map<string, string[]>();
  for (const { path } of blobs) {
    const parts = path.split("/");
    const file = parts.pop() as string;
    const listing = listings.get(parts.join("/"));
    if (listing === undefined) listings.set(parts.join("/"), [file]);
    else listing.push(file);
    let parent = "";
    for (const name of parts) {
      directories.get(parent)!.add(name);
      parent = parent === "" ? name : `${parent}/${name}`;
      if (!directories.has(parent)) directories.set(parent, new Set());
    }
  }
  const contents = new Map<string, string | undefined>();
  const indexByPath = new Map(blobs.map((blob, i) => [blob.path, i]));
  const extension = (path: string): string => /\.[^./]+$/.exec(path)?.[0] ?? path;

  const fetchFrom = (path: string, oid: string): void => {
    const wanted = [oid];
    let bytes = 0;
    for (let i = indexByPath.get(path)! + 1; i < blobs.length && wanted.length < READ_AHEAD_FILES; i++) {
      const next = blobs[i]!;
      if (extension(next.path) !== extension(path) || contents.has(next.oid)) continue;
      bytes += next.sizeBytes;
      if (bytes > READ_AHEAD_BYTES) break;
      wanted.push(next.oid);
    }
    try {
      const out = execFileSync("git", ["cat-file", "--batch"], {
        cwd: repoRoot,
        input: `${wanted.join("\n")}\n`,
        stdio: ["pipe", "pipe", "ignore"],
        maxBuffer: 256 * 1024 * 1024,
      });
      for (const [id, blob] of parseBatchOutput(out)) contents.set(id, blob.toString("utf8"));
    } catch {
      // Fall through: the requested blob is recorded as unreadable.
    }
    if (!contents.has(oid)) contents.set(oid, undefined);
  };

  return {
    isFile: (path) => oids.has(path),
    isDirectory: (path) => directories.has(path),
    subdirectories: (path) => [...(directories.get(path) ?? [])],
    filesIn: (path) => listings.get(path) ?? [],
    read(path) {
      const oid = oids.get(path);
      if (oid === undefined) return undefined;
      if (!contents.has(oid)) fetchFrom(path, oid);
      return contents.get(oid);
    },
  };
}

function parseBatchOutput(buf: Buffer): Map<string, Buffer> {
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
  return blobs;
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
      resolve(parseBatchOutput(Buffer.concat(chunks)));
    });
    child.stdin.end(oids.length > 0 ? `${oids.join("\n")}\n` : "");
  });
}

export interface LineRange {
  start: number;
  end: number;
}

/**
 * Lines of each file that differ from `base`, numbered as the file is now. New and deleted files are
 * left out, since all of them changed. Undefined when Git cannot compare.
 */
export function changedLines(root: string, base: string, exclude: readonly string[] = []): Map<string, LineRange[]> | undefined {
  const diff = gitOutput(root, [
    "-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-color", "--no-renames", "--unified=0", "--src-prefix=a/", "--dst-prefix=b/",
    base, "--", ".", ...exclude,
  ]);
  if (diff === undefined) return undefined;
  const ranges = new Map<string, LineRange[]>();
  let current: LineRange[] | undefined;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) current = undefined;
    // A deleted or new file has /dev/null on one side and stays whole.
    else if (line.startsWith("--- ")) current = line === "--- /dev/null" ? undefined : [];
    else if (line.startsWith("+++ b/") && current !== undefined) ranges.set(line.slice(6).replace(/\t$/, ""), current);
    else if (line.startsWith("@@ ") && current !== undefined) {
      const at = /\+(\d+)(?:,(\d+))? @@/.exec(line);
      if (at === null) continue;
      const start = Number(at[1]);
      const count = at[2] === undefined ? 1 : Number(at[2]);
      // Nothing is left of a pure deletion, so the lines on both sides of it stand in.
      current.push(count === 0 ? { start: Math.max(start, 1), end: start + 1 } : { start, end: start + count - 1 });
    }
  }
  return ranges;
}

export interface Mention {
  path: string;
  line: number;
  text: string;
}

/** Prose, locks and generated output name things without using them. */
const NO_USE = ["*.md", "*.mdx", "*.txt", "*.rst", "*.lock", "*-lock.*", "*.snap", "*.svg", "*.map", "*.min.*", "go.sum", ".kolid/**"].map((p) => `:(exclude,glob)**/${p}`);

/**
 * Lines that hold each name as a whole word, in any text file Git does not ignore, parsed or not.
 * Undefined outside a Git repository.
 */
export function findMentions(root: string, names: readonly string[]): Map<string, Mention[]> | undefined {
  const found = new Map<string, Mention[]>(names.map((n) => [n, []]));
  if (names.length === 0) return found;
  let out: string;
  try {
    out = execFileSync(
      "git",
      ["grep", "--untracked", "--no-color", "--full-name", "-I", "-n", "-z", "-w", "-F", ...names.flatMap((n) => ["-e", n]), "--", ".", ...NO_USE],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 256 * 1024 * 1024 },
    );
  } catch (error) {
    // Git exits with 1 when nothing matches.
    if ((error as { status?: number }).status === 1) return found;
    return undefined;
  }
  for (const row of out.split("\n")) {
    const at = /^([^\0]+)\0(\d+)[\0:](.*)$/s.exec(row);
    if (at === null) continue;
    const mention = { path: at[1] as string, line: Number(at[2]), text: at[3] as string };
    for (const word of new Set(mention.text.match(/[\p{L}_$][\p{L}\p{N}_$]*/gu))) found.get(word)?.push(mention);
  }
  return found;
}
