import { createHash } from "node:crypto";
import type { SarifResult } from "./types.js";

export const KOLID_FINGERPRINT_KEY = "kolid/v1";

/**
 * Normalize a relative artifact URI to POSIX format without leading "./".
 */
export function normalizeArtifactUri(rawUri: string | undefined): string {
  if (rawUri === undefined || rawUri.trim() === "") {
    return "<unknown>";
  }
  let uri = rawUri.trim().replaceAll("\\", "/");
  if (uri.startsWith("file://")) {
    uri = uri.slice("file://".length);
  }
  while (uri.startsWith("./")) {
    uri = uri.slice(2);
  }
  return uri;
}

/**
 * Normalize a code snippet so whitespace/indentation shifts do not alter the hash.
 */
export function normalizeSnippet(snippet: string): string {
  return snippet
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

export interface FingerprintContext {
  toolName: string;
  ruleId: string;
  uri: string;
  enclosingSymbol?: string | undefined;
  snippet?: string | undefined;
  messageText?: string | undefined;
}

/**
 * Compute a line-shift-stable context-anchored fingerprint ("kolid/v1").
 * Anchors on (toolName, ruleId, relativeUri, enclosingSymbol, normalizedSnippetHash)
 * rather than volatile line numbers.
 */
export function computeKolidFingerprint(ctx: FingerprintContext): string {
  const normalizedUri = normalizeArtifactUri(ctx.uri);
  const symbol = (ctx.enclosingSymbol ?? "").trim();
  const normalizedCode =
    ctx.snippet !== undefined && ctx.snippet.trim().length > 0
      ? normalizeSnippet(ctx.snippet)
      : (ctx.messageText ?? "").trim();

  const payload = [
    "kolid/v1",
    ctx.toolName.trim(),
    ctx.ruleId.trim(),
    normalizedUri,
    symbol,
    normalizedCode,
  ].join("\u0000");

  return createHash("sha256").update(payload, "utf8").digest("hex").slice(0, 32);
}

/**
 * Extract snippet from source lines if SARIF result did not include region.snippet.text.
 */
export function extractSnippetFromSource(
  sourceText: string,
  startLine: number | undefined,
  endLine: number | undefined,
): string | undefined {
  if (startLine === undefined || startLine < 1) {
    return undefined;
  }
  const lines = sourceText.replaceAll("\r\n", "\n").split("\n");
  const startIdx = Math.max(0, startLine - 1);
  const resolvedEnd = endLine !== undefined && endLine >= startLine ? endLine : startLine;
  const endIdx = Math.min(lines.length, resolvedEnd);
  if (startIdx >= lines.length) {
    return undefined;
  }
  const slice = lines.slice(startIdx, endIdx).join("\n");
  return slice.trim().length > 0 ? slice : undefined;
}

/**
 * Extract primary URI from a SARIF result.
 */
export function getResultPrimaryUri(result: SarifResult): string {
  const firstLoc = result.locations?.[0];
  return normalizeArtifactUri(firstLoc?.physicalLocation?.artifactLocation?.uri);
}

/**
 * Extract enclosing logical symbol if provided in SARIF result.
 */
export function getResultEnclosingSymbol(result: SarifResult): string | undefined {
  const firstLogical = result.locations?.[0]?.logicalLocations?.[0];
  return firstLogical?.fullyQualifiedName ?? firstLogical?.name;
}

/**
 * Ensure a SARIF result has a stable `partialFingerprints["kolid/v1"]`.
 */
export function ensureResultFingerprint(
  toolName: string,
  result: SarifResult,
  sourceResolver?: (relativeUri: string) => string | undefined,
): string {
  const existing = result.partialFingerprints?.[KOLID_FINGERPRINT_KEY];
  if (existing !== undefined && existing.length > 0) {
    return existing;
  }

  const ruleId = result.ruleId ?? "unknown-rule";
  const uri = getResultPrimaryUri(result);
  const enclosingSymbol = getResultEnclosingSymbol(result);
  const region = result.locations?.[0]?.physicalLocation?.region;

  let snippet = region?.snippet?.text;
  if ((snippet === undefined || snippet.trim().length === 0) && sourceResolver !== undefined) {
    const sourceText = sourceResolver(uri);
    if (sourceText !== undefined) {
      snippet = extractSnippetFromSource(sourceText, region?.startLine, region?.endLine);
    }
  }

  return computeKolidFingerprint({
    toolName,
    ruleId,
    uri,
    enclosingSymbol,
    snippet,
    messageText: result.message.text,
  });
}
