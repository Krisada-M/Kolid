import { createHash } from "node:crypto";

export function hashContent(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex").slice(0, 32);
}

export function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export function hashPathKey(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex").slice(0, 16);
}

export function extractNameTail(targetName: string): string {
  const trimmed = targetName.trim();
  const lastDot = Math.max(trimmed.lastIndexOf("."), trimmed.lastIndexOf("::"), trimmed.lastIndexOf("/"));
  if (lastDot >= 0) {
    const after = trimmed.slice(lastDot + (trimmed[lastDot] === ":" ? 2 : 1));
    return after.length > 0 ? after : trimmed;
  }
  return trimmed;
}

export function toCanonicalPosixPath(relPath: string): string {
  let p = relPath.replaceAll("\\", "/").trim();
  while (p.startsWith("./")) {
    p = p.slice(2);
  }
  return p;
}
